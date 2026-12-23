// =============================================================================
// Edge Function: orcafascio-completar-orcamento
// =============================================================================
// O agente completa a proposta inicial (orçamento base no Orçafascio) com os
// itens do edital que não entraram no cadastro (Passo 2). Ex.: Lago Rodrigues,
// 23/12/2026: 4 itens SINAPI/ORSE recusados pelo Orçafascio (R$ 17.872,64).
//
// Cada item que falta vira um insumo próprio no MyBase com o preço do edital
// (sem BDI) e entra no orçamento no mesmo número de item, como "Emp". O total
// do item fica igual ao do edital. Nada é apagado no Orçafascio.
//
// Itens com preço zero (código da tabela sem preço na data-base) não são
// trocados aqui: o Orçafascio não deixa repetir o número do item e o OrçaPav
// não apaga itens. Voltam na resposta para o agente avisar.
//
// Body: { licitacao_id, credential_id }   (credential_id = login web)
// =============================================================================

import { handleCorsPreflight } from '../_shared/cors.ts';
import { errorResponse, jsonResponse } from '../_shared/json.ts';
import {
  assertPodeEditarLicitacao,
  getServiceRoleClient,
  HttpError,
  requireActiveUser,
} from '../_shared/supabase.ts';
import { authenticateOrcafascioWeb, OrcafascioWebError } from '../_shared/orcafascio-web.ts';
import { authenticateOrcafascio } from '../_shared/orcafascio.ts';
import {
  addItemsBatch,
  type BudgetItem,
  createContext,
  lerListaDeItensJson,
  OrcafascioV2023Error,
} from '../_shared/orcafascio-web-v2023.ts';
import {
  createGroup,
  createResource,
  findGroupByDescription,
  findMyBaseResourceByCode,
  gravarPrecoInsumo,
  pickUF,
  RESOURCE_TYPE,
} from '../_shared/orcafascio-mybase.ts';
import { compararComEdital, lerOrcamentoInicial } from '../_shared/proposta-sobre-inicial.ts';

const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  const cors = handleCorsPreflight(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse(405, 'Use POST.');
  let body: { licitacao_id?: string; credential_id?: string };
  try { body = await req.json(); } catch { return errorResponse(400, 'JSON inválido.'); }
  const licitacaoId = body.licitacao_id?.trim() ?? '';
  const credentialId = body.credential_id?.trim() ?? '';
  if (!UUID_RE.test(licitacaoId) || !UUID_RE.test(credentialId)) {
    return errorResponse(400, 'licitacao_id e credential_id são obrigatórios.');
  }
  const traceId = crypto.randomUUID();
  let admin = getServiceRoleClient(null, traceId);

  try {
    const user = await requireActiveUser(req, ['admin', 'orcamentista']);
    admin = getServiceRoleClient(user.id, traceId);
    const { data: lic } = await admin
      .from('licitacoes')
      .select('id, status, criado_por, numero_edital, municipio, uf, bdi_referencia_edital, orcafascio_orcamento_base_id')
      .eq('id', licitacaoId)
      .maybeSingle();
    if (!lic) return errorResponse(404, 'Licitação não encontrada.');
    assertPodeEditarLicitacao(user, lic);
    if (lic.status !== 'fase1_concluida') {
      return errorResponse(409, 'O orçamento só pode ser completado antes da aprovação da proposta.');
    }
    const budgetId = lic.orcafascio_orcamento_base_id as string | null;
    if (!budgetId) return errorResponse(422, 'A proposta inicial ainda não foi cadastrada no Orçafascio.');

    // ---- 1) O que falta: proposta inicial × planilha do edital ------------
    const webSession = await authenticateOrcafascioWeb(admin, credentialId, { callerUserId: user.id, traceId, licitacaoId });
    const ctx = await createContext(admin, webSession, credentialId, user.id, licitacaoId, traceId,
      () => authenticateOrcafascioWeb(admin, credentialId, { callerUserId: user.id, forceRefresh: true, traceId, licitacaoId }));
    const ler = async () => lerOrcamentoInicial(await lerListaDeItensJson(ctx, budgetId) as Parameters<typeof lerOrcamentoInicial>[0]);
    const antes = await ler();

    const { data: edital, error: edErr } = await admin
      .from('composicoes_extraidas')
      .select('item_codigo, descricao, unidade, quantidade, preco_unitario_sem_bdi, preco_unitario_com_bdi, preco_total, fonte, codigo')
      .eq('licitacao_id', licitacaoId)
      .eq('tipo_linha', 'servico');
    if (edErr) throw edErr;
    const cmp = compararComEdital(antes, edital ?? []);
    const faltando = cmp.itens.filter((i) => i.situacao === 'so_no_edital');
    const zerados = antes.itens.filter((i) => !(i.total_com_bdi > 0)).map((i) => ({
      item_codigo: i.item_codigo, codigo: i.codigo, base: i.base, descricao: i.descricao,
    }));
    if (faltando.length === 0) {
      return jsonResponse({ ok: true, adicionados: [], nao_entraram: [], zerados, total_antes: antes.total_com_bdi, total_depois: antes.total_com_bdi, trace_id: traceId });
    }

    // ---- 2) Insumo próprio com o preço do edital, um por item -------------
    const { data: credApi } = await admin.from('api_credentials').select('id')
      .eq('provider', 'orcafascio').eq('ativo', true).eq('escopo', 'organizacional')
      .eq('metadata->>auth_type', 'api').limit(1).maybeSingle();
    if (!credApi) return errorResponse(422, 'Falta o acesso à API do Orçafascio (MyBase) cadastrado no sistema.');
    const apiSession = await authenticateOrcafascio(admin, credApi.id, { callerUserId: user.id, traceId, licitacaoId });
    const actx = { admin, session: apiSession, credentialId: credApi.id, callerUserId: user.id, licitacaoId, traceId };
    const grupoDescricao = ['EDITAL', lic.numero_edital ?? lic.id.slice(0, 8), lic.municipio, lic.uf]
      .filter(Boolean).join(' / ').slice(0, 200);
    const grupo = (await findGroupByDescription(actx, grupoDescricao)) ?? (await createGroup(actx, { description: grupoDescricao }));
    const uf = pickUF(lic.uf);
    const bdi = Number(lic.bdi_referencia_edital ?? 0);
    const porItem = new Map((edital ?? []).map((e) => [String(e.item_codigo).trim(), e]));
    const prefixo = licitacaoId.slice(0, 6).toUpperCase();

    const itens: BudgetItem[] = [];
    const preparados: Array<{ item_codigo: string; codigo: string; preco_sem_bdi: number; descricao: string }> = [];
    const naoEntraram: Array<{ item_codigo: string; motivo: string }> = [];
    for (const f of faltando) {
      const e = porItem.get(f.item_codigo);
      const qtd = Number(e?.quantidade ?? 0);
      const semBdi = e?.preco_unitario_sem_bdi != null
        ? Number(e.preco_unitario_sem_bdi)
        : Math.floor((Number(e?.preco_unitario_com_bdi ?? 0) / (1 + bdi / 100)) * 100) / 100;
      if (!e || !(qtd > 0) || !(semBdi > 0)) {
        naoEntraram.push({ item_codigo: f.item_codigo, motivo: 'sem quantidade ou preço na planilha do edital' });
        continue;
      }
      const codigo = `ITEM_${prefixo}_${f.item_codigo.replace(/[^0-9A-Za-z]+/g, '_')}`.slice(0, 50);
      const descricao = `${String(e.descricao ?? f.descricao).slice(0, 420)} (edital: ${e.fonte ?? ''} ${e.codigo ?? ''})`.trim();
      try {
        let r = await findMyBaseResourceByCode(actx, codigo);
        if (!r) {
          r = await createResource(actx, {
            group_id: grupo.id, code: codigo, description: descricao, type: RESOURCE_TYPE.SERVICOS,
            unit: String(e.unidade ?? 'UN').slice(0, 20), local: uf,
            pnd: semBdi, pd: semBdi, pndi: semBdi, pdi: semBdi,
            note: `Item ${f.item_codigo} do edital incluído pelo OrçaPav com o preço do edital (o código original não entrou no Orçafascio).`,
          });
        }
        if (Math.abs(Number(r.locals?.[uf]?.pnd ?? 0) - semBdi) >= 0.005) {
          const g = await gravarPrecoInsumo(actx, r, uf, semBdi);
          if (!g.ok) throw new Error('o Orçafascio não gravou o preço');
        }
        itens.push({ kind: 'resource', itemization: f.item_codigo, base: 'Emp', base_id: crypto.randomUUID(), public_banco_id: '', code: codigo, qty: qtd });
        preparados.push({ item_codigo: f.item_codigo, codigo, preco_sem_bdi: semBdi, descricao: String(e.descricao ?? '') });
      } catch (err) {
        naoEntraram.push({ item_codigo: f.item_codigo, motivo: err instanceof Error ? err.message.slice(0, 150) : String(err) });
      }
    }

    // ---- 3) Inclui no orçamento e confere relendo -------------------------
    if (itens.length > 0) await addItemsBatch(ctx, budgetId, itens);
    let depois = antes;
    for (const ms of [4000, 6000, 8000, 10000]) {
      await esperar(ms);
      depois = await ler();
      const presentes = new Set(depois.itens.map((i) => i.item_codigo));
      if (preparados.every((p) => presentes.has(p.item_codigo))) break;
    }
    const presentes = new Set(depois.itens.map((i) => i.item_codigo));
    const adicionados = preparados.filter((p) => presentes.has(p.item_codigo));
    for (const p of preparados) {
      if (!presentes.has(p.item_codigo)) naoEntraram.push({ item_codigo: p.item_codigo, motivo: 'o Orçafascio não mostrou o item depois de incluir' });
    }

    await admin.rpc('registrar_evento_orcamento', {
      p_licitacao_id: licitacaoId,
      p_acao: 'completar_orcamento_base',
      p_usuario_id: user.id,
      p_valor_anterior: { total: antes.total_com_bdi },
      p_valor_novo: { total: depois.total_com_bdi, adicionados, nao_entraram: naoEntraram },
      p_motivo: null,
      p_trace_id: traceId,
    });
    {
      const { data: l2 } = await admin.from('licitacoes').select('cadastro_resumo').eq('id', licitacaoId).maybeSingle();
      await admin.from('licitacoes').update({
        cadastro_resumo: { ...((l2?.cadastro_resumo as Record<string, unknown> | null) ?? {}), total_orcafascio_com_bdi: depois.total_com_bdi },
      }).eq('id', licitacaoId);
    }

    return jsonResponse({
      ok: true,
      adicionados,
      nao_entraram: naoEntraram,
      zerados,
      total_antes: antes.total_com_bdi,
      total_depois: depois.total_com_bdi,
      budget_url: `https://app.orcafascio.com/orc/orcamentos/${budgetId}`,
      trace_id: traceId,
    });
  } catch (err) {
    if (err instanceof OrcafascioWebError) return errorResponse(502, `Não consegui entrar no Orçafascio: ${err.message}`);
    if (err instanceof OrcafascioV2023Error) return errorResponse(502, err.message, { endpoint: err.endpoint });
    if (err instanceof HttpError) return errorResponse(err.status, err.message, { trace_id: traceId });
    console.error(`[completar-orcamento] trace=${traceId}`, err);
    return errorResponse(500, 'Erro ao completar o orçamento.', { trace_id: traceId, detalhe: err instanceof Error ? err.message : String(err) });
  }
});
