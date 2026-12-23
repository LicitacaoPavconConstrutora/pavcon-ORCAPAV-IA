// =============================================================================
// Edge Function: orcafascio-teste-completo (TESTE CONTROLADO, com escrita)
// =============================================================================
// Pedido do usuário em 23/12/2026: montar do zero no Orçafascio um orçamento
// completo — SINAPI, SEINFRA, SBC, BDI, composição própria e insumos — e
// depois aplicar 5% de desconto numa cópia, para provar o fluxo de ponta a
// ponta sem depender da extração.
//
// Segurança:
// - Acesso só com x-diag-token (SHA-256 em public.diag_tokens, não expirado),
//   o mesmo esquema da orcafascio-inspecionar.
// - Só cria coisas novas, sempre com "TESTE ORÇAPAV" no nome: um orçamento,
//   uma composição no MyBase (grupo "TESTE ORÇAPAV") e, no desconto, a CÓPIA
//   de um orçamento. Nunca exclui nem altera orçamento que não criou.
//
// Ações (POST JSON):
//   { "acao": "montar" }                      → cria e devolve o relatório
//   { "acao": "desconto", "budget_id": "…", "pct": 5 } → copia e aplica pct
// =============================================================================

import { handleCorsPreflight } from '../_shared/cors.ts';
import { errorResponse, jsonResponse } from '../_shared/json.ts';
import { getServiceRoleClient } from '../_shared/supabase.ts';
import { authenticateOrcafascioWeb } from '../_shared/orcafascio-web.ts';
import { authenticateOrcafascio } from '../_shared/orcafascio.ts';
import {
  addItemsBatch,
  aguardarItensBudget,
  ajustarValorEstrito,
  type BudgetItem,
  copyBudget,
  createBudget,
  createContext,
  lerItensBudget,
  updateBases,
  updateBdi,
  updateLeisSociais,
  verificarBudgetAbre,
} from '../_shared/orcafascio-web-v2023.ts';
import {
  addBasesToComposition,
  addItemsToComposition,
  createComposition,
  createGroup,
  findCompositionByCode,
  findGroupByDescription,
  findMyBaseResourceByCode,
  getComposition,
  gravarPrecoInsumo,
  ROUNDING_TYPE,
} from '../_shared/orcafascio-mybase.ts';

const BASE = 'https://app.orcafascio.com';
type OpContext = Awaited<ReturnType<typeof createContext>>;
const UF = 'PI';

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
const uuid = () => crypto.randomUUID();

interface Achado { base: string; codigo: string; descricao: string; unidade: string; pr_unitario: string; banco_id: string }

/** Busca da tela "Adicionar item" (autocompletar.json). Só leitura. */
async function buscar(ctx: OpContext, budgetId: string, banco: string, classe: 'composicao' | 'insumo', field: 'codigo' | 'descricao', filtro: string): Promise<Achado[]> {
  const q = new URLSearchParams({ field, banco, classe, filtro });
  const r = await fetch(`${BASE}/orc/orcamentos/${budgetId}/composicoes/autocompletar.json?${q}`, {
    headers: { Cookie: ctx.session.cookie_header, Accept: 'application/json', 'X-Requested-With': 'XMLHttpRequest', 'User-Agent': 'pavcon-licitacoes/0.1 (teste)' },
    redirect: 'manual',
  });
  if (r.status !== 200) { await r.body?.cancel(); return []; }
  try { return (await r.json()) as Achado[]; } catch { return []; }
}
const temPreco = (a: Achado) => /\d/.test(a.pr_unitario ?? '') && !/sem valor/i.test(a.pr_unitario ?? '') && !/^0+(,0+)?$/.test((a.pr_unitario ?? '').trim());

/** Primeiro resultado com preço entre vários termos de busca. */
async function primeiro(ctx: OpContext, budgetId: string, banco: string, classe: 'composicao' | 'insumo', field: 'codigo' | 'descricao', termos: string[], log: unknown[]): Promise<Achado | null> {
  for (const t of termos) {
    const res = await buscar(ctx, budgetId, banco, classe, field, t);
    // Insumo SINAPI vem com 8 dígitos ("00000370"): compara sem os zeros à esquerda.
    const semZeros = (c: string) => c.replace(/^0+(?=\d)/, '');
    const ok = res.find((a) => temPreco(a) && (field !== 'codigo' || semZeros(a.codigo) === semZeros(t))) ?? null;
    log.push({ banco, classe, field, termo: t, resultados: res.length, escolhido: ok ? `${ok.codigo} ${ok.descricao.slice(0, 60)} (${ok.pr_unitario})` : null });
    if (ok) return ok;
  }
  return null;
}

Deno.serve(async (req) => {
  const cors = handleCorsPreflight(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse(405, 'Use POST.');
  const admin = getServiceRoleClient('teste-completo-orcafascio');
  const token = req.headers.get('x-diag-token') ?? '';
  if (token.length < 32) return errorResponse(403, 'Proibido.');
  const { data: tok } = await admin.from('diag_tokens').select('id').eq('token_hash', await sha256(token))
    .gt('expira_em', new Date().toISOString()).maybeSingle();
  if (!tok) return errorResponse(403, 'Proibido.');

  let body: { acao?: string; budget_id?: string; pct?: number; tipo?: number; codigo?: string; id?: string; preco?: number; uf?: string };
  try { body = await req.json(); } catch { return errorResponse(400, 'JSON inválido.'); }

  const { data: credWeb } = await admin.from('api_credentials').select('id').eq('provider', 'orcafascio').eq('ativo', true)
    .eq('escopo', 'organizacional').eq('metadata->>auth_type', 'web').limit(1).maybeSingle();
  if (!credWeb) return errorResponse(422, 'Sem credencial web do Orçafascio.');
  const { data: adm } = await admin.from('profiles').select('id').eq('role', 'admin').eq('ativo', true).limit(1).maybeSingle();
  const callerUserId = (adm?.id as string) ?? '';
  const traceId = crypto.randomUUID(); // audit_log_integracoes.trace_id é uuid
  const sessao = await authenticateOrcafascioWeb(admin, credWeb.id, { callerUserId, traceId });
  const ctx = await createContext(admin, sessao, credWeb.id, callerUserId, null, traceId,
    () => authenticateOrcafascioWeb(admin, credWeb.id, { callerUserId, forceRefresh: true, traceId }));

  const log: unknown[] = [];
  try {
    if (body.acao === 'desconto') {
      const origem = String(body.budget_id ?? '');
      const pct = Number(body.pct ?? 5);
      if (!/^[a-f0-9]{24}$/.test(origem) || !(pct > 0 && pct < 50)) return errorResponse(400, 'budget_id (24 hex) e pct entre 0 e 50.');
      const antes = await lerItensBudget(ctx, origem);
      const { budget_id: copia } = await copyBudget(ctx, origem, `TESTE ORÇAPAV — CÓPIA COM ${pct}% DE DESCONTO`);
      let abre = null;
      for (const ms of [2000, 3000, 5000]) { await esperar(ms); abre = await verificarBudgetAbre(ctx, copia); if (abre.ok) break; }
      if (!abre?.ok) return jsonResponse({ ok: false, etapa: 'copia', copia, abre }, 502);
      let ajuste: unknown = null;
      let erroAjuste: unknown = null;
      try { ajuste = await ajustarValorEstrito(ctx, copia, 0, { pct, tipo: body.tipo === 4 ? 4 : 3 }); }
      catch (e) { erroAjuste = { mensagem: e instanceof Error ? e.message : String(e), detalhes: (e as { details?: unknown }).details ?? null }; }
      await esperar(3000);
      const depois = await lerItensBudget(ctx, copia);
      return jsonResponse({
        ok: erroAjuste == null, pct, origem, copia,
        link_origem: `${BASE}/orc/orcamentos/${origem}`, link_copia: `${BASE}/orc/orcamentos/${copia}`,
        total_origem: antes.total_com_bdi, total_copia: depois.total_com_bdi,
        tipo_ajuste: body.tipo === 4 ? '4 — Ajuste RDC (desconta tudo, inclusive mão de obra)' : '3 — Somente Preços (mão de obra fica igual, Acórdão 938/2014 TCU)',
        alvo_exato: antes.total_com_bdi != null ? Math.round(antes.total_com_bdi * (1 - pct / 100) * 100) / 100 : null,
        desconto_efetivo_pct: antes.total_com_bdi && depois.total_com_bdi != null
          ? Math.round((1 - depois.total_com_bdi / antes.total_com_bdi) * 10000) / 100 : null,
        trace_id: traceId,
        itens_origem: { etapas: antes.etapas, composicoes: antes.composicoes },
        itens_copia: { etapas: depois.etapas, composicoes: depois.composicoes },
        ajuste, erro_ajuste: erroAjuste,
      });
    }

    // Só leitura: como a composição própria ficou no MyBase (itens, bases, preços).
    if (body.acao === 'propria') {
      const { data: credApi } = await admin.from('api_credentials').select('id').eq('provider', 'orcafascio').eq('ativo', true)
        .eq('escopo', 'organizacional').eq('metadata->>auth_type', 'api').limit(1).maybeSingle();
      if (!credApi) return errorResponse(422, 'Sem credencial da API paga (auth_type=api).');
      const sApi = await authenticateOrcafascio(admin, credApi.id, { callerUserId, traceId });
      const actx = { admin, session: sApi, credentialId: credApi.id, callerUserId, traceId };
      const porCodigo = body.codigo ? await findCompositionByCode(actx, String(body.codigo)).catch((e) => ({ erro: String(e) })) : null;
      const id = body.id ?? (porCodigo as { id?: string } | null)?.id;
      const porId = id ? await getComposition(actx, String(id)).catch((e) => ({ erro: e instanceof Error ? e.message : String(e), detalhes: (e as { details?: unknown }).details ?? null })) : null;
      return jsonResponse({ ok: true, por_codigo: porCodigo, por_id: porId });
    }

    // Só leitura: um insumo próprio do MyBase (preços por UF, data, status).
    if (body.acao === 'insumo_proprio') {
      const { data: credApi } = await admin.from('api_credentials').select('id').eq('provider', 'orcafascio').eq('ativo', true)
        .eq('escopo', 'organizacional').eq('metadata->>auth_type', 'api').limit(1).maybeSingle();
      if (!credApi) return errorResponse(422, 'Sem credencial da API paga (auth_type=api).');
      const sApi = await authenticateOrcafascio(admin, credApi.id, { callerUserId, traceId });
      const actx = { admin, session: sApi, credentialId: credApi.id, callerUserId, traceId };
      const insumo = await findMyBaseResourceByCode(actx, String(body.codigo ?? '')).catch((e) => ({ erro: e instanceof Error ? e.message : String(e) }));
      return jsonResponse({ ok: true, insumo });
    }

    // Grava o preço de UM insumo próprio do MyBase (escrita) e confere relendo.
    if (body.acao === 'preco_insumo') {
      const preco = Number(body.preco);
      const uf = String(body.uf ?? 'PI').toUpperCase().slice(0, 2);
      if (!body.codigo || !(preco > 0)) return errorResponse(400, 'codigo e preco > 0.');
      const { data: credApi } = await admin.from('api_credentials').select('id').eq('provider', 'orcafascio').eq('ativo', true)
        .eq('escopo', 'organizacional').eq('metadata->>auth_type', 'api').limit(1).maybeSingle();
      if (!credApi) return errorResponse(422, 'Sem credencial da API paga (auth_type=api).');
      const sApi = await authenticateOrcafascio(admin, credApi.id, { callerUserId, traceId });
      const actx = { admin, session: sApi, credentialId: credApi.id, callerUserId, traceId };
      const insumo = await findMyBaseResourceByCode(actx, String(body.codigo));
      if (!insumo) return errorResponse(404, 'Insumo não encontrado no MyBase.');
      const r = await gravarPrecoInsumo(actx, insumo, uf, preco);
      return jsonResponse({ ...r, codigo: insumo.code, uf, preco });
    }

    if (body.acao !== 'montar') return errorResponse(400, 'acao: montar | desconto | propria | insumo_proprio | preco_insumo');
    const carimbo = new Date().toISOString().slice(0, 16).replace(/[-:T]/g, '');

    // 1) Orçamento, bases, BDI, encargos
    const { budget_id } = await createBudget(ctx, {
      codigo: `TESTE-ORCAPAV-${carimbo}`,
      descricao: `TESTE ORÇAPAV ${carimbo} — SINAPI, SEINFRA, SBC, BDI, composição própria e insumos`,
    } as Parameters<typeof createBudget>[1]);
    log.push({ etapa: 'orcamento', budget_id });
    const mes = new Date();
    const mm = String(mes.getUTCMonth() + 1).padStart(2, '0');
    const bases = await updateBases(ctx, budget_id, {
      atualizar_composicoes: true,
      bancos: [
        { nome: 'SINAPI', estado: UF, data: `${mm}/${mes.getUTCFullYear()}` },
        { nome: 'SEINFRA', data: '028' },
        { nome: 'SBC', estado: UF, data: `${mm}/${mes.getUTCFullYear()}` },
      ],
    });
    log.push({ etapa: 'bases', bases });
    await updateBdi(ctx, budget_id, { bdi_manual: 25, no_final: false });
    await updateLeisSociais(ctx, budget_id, { desonerado: false });
    log.push({ etapa: 'bdi', bdi: 25, encargos: 'não desonerado' });

    // 2) Itens reais, achados na busca do próprio Orçafascio
    const sinapiComp = [
      await primeiro(ctx, budget_id, 'SINAPI', 'composicao', 'codigo', ['87878', '103324', '87905'], log),
      await primeiro(ctx, budget_id, 'SINAPI', 'composicao', 'codigo', ['103335', '103330', '89168'], log),
      await primeiro(ctx, budget_id, 'SINAPI', 'composicao', 'codigo', ['94971', '94965', '92873'], log),
    ];
    const sinapiIns = [
      await primeiro(ctx, budget_id, 'SINAPI', 'insumo', 'codigo', ['370', '00370', '367'], log),
      await primeiro(ctx, budget_id, 'SINAPI', 'insumo', 'codigo', ['1379', '01379', '1382'], log),
    ];
    const seinfraComp = [
      await primeiro(ctx, budget_id, 'SEINFRA', 'composicao', 'descricao', ['ALVENARIA', 'REBOCO', 'CHAPISCO'], log),
      await primeiro(ctx, budget_id, 'SEINFRA', 'composicao', 'descricao', ['PINTURA', 'EMASSAMENTO', 'SELADOR'], log),
    ];
    const seinfraIns = [await primeiro(ctx, budget_id, 'SEINFRA', 'insumo', 'descricao', ['CIMENTO', 'AREIA', 'BRITA'], log)];
    const sbcComp = [
      await primeiro(ctx, budget_id, 'SBC', 'composicao', 'descricao', ['CHAPISCO', 'REBOCO', 'ALVENARIA'], log),
      await primeiro(ctx, budget_id, 'SBC', 'composicao', 'descricao', ['CONCRETO', 'PISO', 'CONTRAPISO'], log),
    ];
    const sbcIns = [await primeiro(ctx, budget_id, 'SBC', 'insumo', 'descricao', ['AREIA', 'CIMENTO', 'TIJOLO'], log)];

    // 3) Composição própria no MyBase (API paga), com insumo, mão de obra e sub-composição SINAPI
    let propria: { codigo: string; id?: string; erro?: string; itens?: unknown } | null = null;
    const { data: credApi } = await admin.from('api_credentials').select('id').eq('provider', 'orcafascio').eq('ativo', true)
      .eq('escopo', 'organizacional').eq('metadata->>auth_type', 'api').limit(1).maybeSingle();
    const codigoPropria = `TORCAPAV${carimbo.slice(2)}`;
    if (credApi) {
      try {
        const sApi = await authenticateOrcafascio(admin, credApi.id, { callerUserId, traceId });
        const actx = { admin, session: sApi, credentialId: credApi.id, callerUserId, traceId };
        const g = (await findGroupByDescription(actx, 'TESTE ORÇAPAV')) ?? (await createGroup(actx, { description: 'TESTE ORÇAPAV' }));
        const comp = await createComposition(actx, {
          code: codigoPropria, description: `TESTE ORÇAPAV — REVESTIMENTO PRÓPRIO ${carimbo}`, labor: false, type: 'REVE',
          unit: 'M2', local: UF, rounding_type: ROUNDING_TYPE.TRUNCAR_2_CASAS, is_sicro: false,
          note: 'Criada pela função de teste do OrçaPav (23/12/2026).',
        } as Parameters<typeof createComposition>[1]);
        // Mesmo formato que o Passo 1 usa e o Orçafascio aceita: versão + encargos.
        const vSinapi = (bases as { versoes?: Record<string, string | null> }).versoes?.SINAPI ?? '';
        try { await addBasesToComposition(actx, comp.id, [{ name: 'SINAPI', local: UF, version: vSinapi, status: true, with_labor_charges: true }] as never); }
        catch (e) { log.push({ etapa: 'propria_bases', erro: e instanceof Error ? e.message : String(e) }); }
        const itensP: Array<{ payload: Record<string, unknown>; ok?: boolean; erro?: string }> = [];
        const subitens: Array<Record<string, unknown>> = [];
        if (sinapiIns[0]) subitens.push({ bank: 'SINAPI', code: sinapiIns[0].codigo, qty: 0.03, is_resource: true });
        if (sinapiIns[1]) subitens.push({ bank: 'SINAPI', code: sinapiIns[1].codigo, qty: 2.5, is_resource: true });
        subitens.push({ bank: 'SINAPI', code: '88316', qty: 0.6, type: 'composition' }); // servente com encargos
        subitens.push({ bank: 'SINAPI', code: '88309', qty: 0.4, type: 'composition' }); // pedreiro com encargos
        for (const s of subitens) {
          try { await addItemsToComposition(actx, comp.id, [s] as never); itensP.push({ payload: s, ok: true }); }
          catch (e) { itensP.push({ payload: s, ok: false, erro: (e instanceof Error ? e.message : String(e)).slice(0, 200) }); }
        }
        propria = { codigo: codigoPropria, id: comp.id, itens: itensP };
        log.push({ etapa: 'propria', grupo: g.id, ...propria });
      } catch (e) {
        propria = { codigo: codigoPropria, erro: e instanceof Error ? e.message : String(e) };
        log.push({ etapa: 'propria', ...propria });
      }
    } else {
      log.push({ etapa: 'propria', erro: 'sem credencial da API paga (auth_type=api)' });
    }
    // A composição aparece na busca "Próprio" (banco=Emp) depois de alguns segundos.
    let propriaAchada: Achado | null = null;
    for (let i = 0; i < 5 && propria?.id && !propriaAchada; i++) {
      await esperar(3000);
      propriaAchada = (await buscar(ctx, budget_id, 'Emp', 'composicao', 'codigo', codigoPropria)).find((a) => a.codigo === codigoPropria) ?? null;
    }
    log.push({ etapa: 'propria_na_busca', achada: propriaAchada ? `${propriaAchada.codigo} (${propriaAchada.pr_unitario})` : null });

    // 4) Monta a árvore
    const itens: BudgetItem[] = [];
    const etapa = (n: string, d: string) => itens.push({ kind: 'phase', itemization: n, descr: d, qty: 1 });
    const linha = (kind: 'composition' | 'resource', n: string, a: Achado | null, qty: number, base?: string) => {
      if (!a) return;
      itens.push({ kind, itemization: n, base: base ?? a.base, base_id: uuid(), public_banco_id: a.banco_id ?? '', code: a.codigo, qty } as BudgetItem);
    };
    etapa('1', 'SERVIÇOS SINAPI');
    sinapiComp.forEach((a, i) => linha('composition', `1.${i + 1}`, a, [120, 85.5, 12.3][i]));
    etapa('2', 'SERVIÇOS SEINFRA');
    seinfraComp.forEach((a, i) => linha('composition', `2.${i + 1}`, a, [60, 140][i]));
    etapa('3', 'SERVIÇOS SBC');
    sbcComp.forEach((a, i) => linha('composition', `3.${i + 1}`, a, [75, 40][i]));
    etapa('4', 'COMPOSIÇÃO PRÓPRIA');
    if (propriaAchada) linha('composition', '4.1', propriaAchada, 200, 'Emp');
    etapa('5', 'INSUMOS');
    let k = 1;
    for (const [a, q] of [[sinapiIns[0], 15], [sinapiIns[1], 50], [seinfraIns[0], 20], [sbcIns[0], 10]] as const) {
      if (a) linha('resource', `5.${k++}`, a, q);
    }
    const esperados = itens.filter((i) => i.kind !== 'phase').length;
    await addItemsBatch(ctx, budget_id, itens);
    const lido = await aguardarItensBudget(ctx, budget_id, esperados, 75000);
    const final = await lerItensBudget(ctx, budget_id);
    return jsonResponse({
      ok: final.composicoes >= esperados,
      budget_id,
      link: `${BASE}/orc/orcamentos/${budget_id}`,
      enviados: { etapas: 5, itens: esperados, detalhe: itens.filter((i) => i.kind !== 'phase').map((i) => `${i.itemization} ${i.kind} ${(i as { base: string }).base} ${(i as { code: string }).code} × ${i.qty}`) },
      no_orcafascio: { etapas: final.etapas, itens: final.composicoes, total_com_bdi: final.total_com_bdi },
      aguardou: lido,
      propria,
      log,
    });
  } catch (e) {
    return jsonResponse({ ok: false, erro: e instanceof Error ? e.message : String(e), detalhes: (e as { details?: unknown }).details ?? null, log }, 502);
  }
});
