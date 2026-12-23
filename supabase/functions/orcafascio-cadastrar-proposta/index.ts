// =============================================================================
// Edge Function: orcafascio-cadastrar-proposta
// =============================================================================
// Cria a PROPOSTA READEQUADA no Orçafascio:
//   1. calcula o valor da proposta NO SERVIDOR (módulo único calculo-proposta),
//      a partir dos itens extraídos; o cliente não manda mais o valor;
//   2. copia o orçamento base;
//   3. confere que a cópia abre (200 + página do próprio orçamento);
//   4. aplica "Ajustar valor" exigindo o 302 de sucesso do Orçafascio;
//   5. confere de novo e só então grava o budget_id na licitação.
//
// Cada tentativa fica registrada em orcamento_propostas (iniciada → criada →
// verificada | falhou). A aprovação (RPC aprovar_proposta) só aceita uma
// proposta "verificada".
//
// Body (JSON):
//   {
//     licitacao_id, credential_id, desconto_percentual,
//     aceitar_mo_estimada?: boolean,   // obrigatório quando há MO estimada
//     desconto_linear?: boolean,       // edital exige desconto linear → Ajuste RDC
//     valor_override?: number,         // só admin, com motivo, ≤ total do edital
//     motivo_override?: string,
//     modo_arredondamento?: 'truncar' | 'arredondar'
//   }
// =============================================================================

import { handleCorsPreflight } from '../_shared/cors.ts';
import { errorResponse, jsonResponse } from '../_shared/json.ts';
import {
  assertPodeEditarLicitacao,
  getServiceRoleClient,
  HttpError,
  requireActiveUser,
} from '../_shared/supabase.ts';
import {
  authenticateOrcafascioWeb,
  OrcafascioWebError,
} from '../_shared/orcafascio-web.ts';
import {
  ajustarValorEstrito,
  copyBudget,
  createContext,
  OrcafascioV2023Error,
  verificarBudgetAbre,
} from '../_shared/orcafascio-web-v2023.ts';
import {
  calcularPropostaItens,
  type ItemCalculo,
  type ModoArredondamento,
} from '../_shared/calculo-proposta.ts';

interface RequestBody {
  licitacao_id?: string;
  credential_id?: string;
  desconto_percentual?: number;
  aceitar_mo_estimada?: boolean;
  /** Edital exige desconto linear: desconto sobre o preço inteiro, MO inclusive,
   * e Ajuste RDC (tipo 4) no Orçafascio. Sem isso: "Somente Preços" (tipo 3). */
  desconto_linear?: boolean;
  valor_override?: number;
  motivo_override?: string;
  modo_arredondamento?: ModoArredondamento;
  trace_id?: string;
  /** Campos da tela antiga (antes de dez/2026). Ignorados, mas indicam o cliente legado. */
  valor_proposta?: number;
  skip_ajustar_valor?: boolean;
}

const ERR_AUTH_TO_HTTP: Record<OrcafascioWebError['code'], number> = {
  credential_not_found: 404,
  credential_inactive: 403,
  credential_wrong_provider: 400,
  credential_no_email: 422,
  credential_wrong_auth_type: 400,
  vault_unreadable: 500,
  csrf_not_found: 502,
  login_rejected: 422,
  login_unreachable: 502,
  login_unexpected: 502,
};

const OPERACAO = 'cadastrar_proposta';
const esperar = (ms: number) => new Promise((r) => setTimeout(r, ms));
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

Deno.serve(async (req: Request) => {
  const cors = handleCorsPreflight(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse(405, 'Use POST.');

  let body: RequestBody;
  try { body = await req.json(); } catch { return errorResponse(400, 'JSON inválido.'); }

  const licitacaoId = body.licitacao_id?.trim() ?? '';
  const credentialId = body.credential_id?.trim() ?? '';
  const desconto = Number(body.desconto_percentual);
  const traceId = crypto.randomUUID();

  if (!UUID_RE.test(licitacaoId)) return errorResponse(400, 'licitacao_id inválido.');
  if (!UUID_RE.test(credentialId)) return errorResponse(400, 'credential_id inválido.');
  if (!Number.isFinite(desconto) || desconto <= 0 || desconto >= 100) {
    return errorResponse(400, 'desconto_percentual deve ficar entre 0 e 100.');
  }
  const modo: ModoArredondamento = body.modo_arredondamento === 'arredondar' ? 'arredondar' : 'truncar';
  const descontoLinear = body.desconto_linear === true;

  let lockAdquirido = false;
  let propostaId: string | null = null;
  let budgetCriado: string | null = null;
  let admin = getServiceRoleClient(null, traceId);

  const urlCriado = () => (budgetCriado ? `https://app.orcafascio.com/orc/orcamentos/${budgetCriado}` : null);
  const falhar = async (status: number, mensagem: string, detalhe: Record<string, unknown> = {}) => {
    if (propostaId) {
      await admin.from('orcamento_propostas').update({
        status: 'falhou',
        budget_id: budgetCriado,
        detalhe: { motivo: mensagem, ...detalhe, trace_id: traceId, url_final: urlCriado() },
        atualizado_em: new Date().toISOString(),
      }).eq('id', propostaId);
    }
    return errorResponse(status, mensagem, {
      trace_id: traceId,
      proposta_id: propostaId,
      budget_id_criado: budgetCriado,
      budget_url: urlCriado(),
      orientacao: budgetCriado
        ? `Foi criada uma cópia no Orçafascio que NÃO foi vinculada à licitação (link abaixo). Confira ou apague-a antes de tentar de novo.`
        : null,
      ...detalhe,
    });
  };

  try {
    const usuario = await requireActiveUser(req, ['admin', 'orcamentista']);
    admin = getServiceRoleClient(usuario.id, traceId);

    // ---- 1) Licitação e permissões -----------------------------------------
    const { data: lic, error: licErr } = await admin
      .from('licitacoes')
      .select('id, titulo, status, criado_por, revisao_numero, bdi_referencia_edital, orcafascio_orcamento_base_id')
      .eq('id', licitacaoId)
      .maybeSingle();
    if (licErr || !lic) return errorResponse(404, 'Licitação não encontrada.');
    assertPodeEditarLicitacao(usuario, lic);
    if (lic.status !== 'fase1_concluida') {
      return errorResponse(409, lic.status === 'finalizado'
        ? 'Proposta já aprovada. Abra uma nova revisão para gerar outra.'
        : `O orçamento base precisa estar concluído (status atual: "${lic.status}").`);
    }
    const sourceBudgetId = lic.orcafascio_orcamento_base_id as string | null;
    if (!sourceBudgetId || !/^[a-f0-9]{24}$/.test(sourceBudgetId)) {
      return errorResponse(422, 'Orçamento base do Orçafascio não está vinculado. Cadastre o orçamento base primeiro.');
    }

    // ---- 2) Cálculo no servidor --------------------------------------------
    let bdi = lic.bdi_referencia_edital != null ? Number(lic.bdi_referencia_edital) : null;
    if (bdi == null) {
      const { data: extr } = await admin
        .from('extracoes_ocr')
        .select('json_corrigido, json_extraido')
        .eq('licitacao_id', licitacaoId)
        .in('status', ['sucesso', 'revisada_humano'])
        .order('created_at', { ascending: false })
        .limit(1)
        .maybeSingle();
      const cab = ((extr?.json_corrigido ?? extr?.json_extraido) as
        { cabecalho?: { bdi_percentual?: number | string } } | null)?.cabecalho;
      if (cab?.bdi_percentual != null && cab.bdi_percentual !== '') bdi = Number(cab.bdi_percentual);
    }
    if (bdi == null || !Number.isFinite(bdi)) {
      return errorResponse(422, 'BDI do edital não informado. Preencha o BDI na revisão da extração.');
    }

    const { data: comps, error: compErr } = await admin
      .from('composicoes_extraidas')
      .select('id, item_codigo, descricao, fonte, codigo, unidade, quantidade, preco_unitario_sem_bdi, preco_unitario_com_bdi, ordem')
      .eq('licitacao_id', licitacaoId)
      .eq('tipo_linha', 'servico')
      .order('ordem', { ascending: true });
    if (compErr) throw compErr;
    if (!comps || comps.length === 0) return errorResponse(422, 'Nenhum item de serviço extraído.');

    const propriaIds = comps.filter((c) => String(c.fonte ?? '').toUpperCase() === 'PROPRIA').map((c) => c.id);
    const subsPorComp = new Map<string, ItemCalculo['subitens']>();
    if (propriaIds.length > 0) {
      const { data: subs, error: subErr } = await admin
        .from('composicao_propria_itens')
        .select('composicao_extraida_id, classe, unidade, descricao, coeficiente, preco_unitario')
        .in('composicao_extraida_id', propriaIds);
      if (subErr) throw subErr;
      for (const s of subs ?? []) {
        const k = s.composicao_extraida_id as string;
        if (!subsPorComp.has(k)) subsPorComp.set(k, []);
        subsPorComp.get(k)!.push(s);
      }
    }

    const calculo = calcularPropostaItens(
      comps.map((c) => ({
        id: c.id,
        item_codigo: c.item_codigo,
        descricao: c.descricao,
        fonte: c.fonte,
        codigo: c.codigo,
        unidade: c.unidade,
        quantidade: c.quantidade,
        pu_sem_bdi: c.preco_unitario_sem_bdi,
        pu_com_bdi: c.preco_unitario_com_bdi,
        subitens: subsPorComp.get(c.id) ?? [],
      })),
      { bdiPercentual: bdi, descontoPercentual: desconto, modo, descontoLinear },
    );

    // Tela antiga (ainda publicada até o merge do frontend novo) não tem a
    // caixa de aceite: a chamada dela conta como aceite implícito, registrado
    // em orcamento_propostas.detalhe. O valor continua calculado aqui.
    const clienteLegado = body.aceitar_mo_estimada === undefined &&
      ('valor_proposta' in body || 'skip_ajustar_valor' in body);
    const aceiteMo = body.aceitar_mo_estimada === true || clienteLegado;
    if (calculo.requer_aceite_mo_estimada && !aceiteMo) {
      return errorResponse(422,
        `${calculo.itens_mo_estimada} item(ns) usam % de mão de obra estimado (não há decomposição). ` +
        'Confirme que aceita a estimativa para gerar a proposta.',
        { codigo: 'mo_estimada_requer_aceite', itens_mo_estimada: calculo.itens_mo_estimada, alertas: calculo.alertas });
    }

    let valorAlvo = calculo.total_proposta;
    let metodo: 'calculado' | 'override' = 'calculado';
    const motivoOverride = body.motivo_override?.trim() ?? '';
    if (body.valor_override != null) {
      const v = Number(body.valor_override);
      if (usuario.role !== 'admin') {
        return errorResponse(403, 'Só administradores podem informar um valor diferente do calculado.');
      }
      if (motivoOverride.length < 10) {
        return errorResponse(400, 'Informe o motivo do valor manual (mínimo 10 caracteres).');
      }
      if (!Number.isFinite(v) || v <= 0) return errorResponse(400, 'Valor manual inválido.');
      valorAlvo = Math.round(v * 100) / 100;
      metodo = 'override';
    }
    if (valorAlvo > calculo.total_edital) {
      return errorResponse(422,
        `Valor da proposta (R$ ${valorAlvo.toFixed(2)}) acima do total do edital (R$ ${calculo.total_edital.toFixed(2)}).`);
    }

    // ---- 3) Trava contra dois cliques / duas abas --------------------------
    const { data: lock, error: lockErr } = await admin.rpc('adquirir_operacao', {
      p_licitacao_id: licitacaoId, p_operacao: OPERACAO, p_ttl_minutos: 10,
    });
    if (lockErr) throw lockErr;
    if (lock !== true) {
      return errorResponse(409, 'Já existe uma operação em andamento nesta licitação. Aguarde ela terminar.');
    }
    lockAdquirido = true;

    const { data: prop, error: propErr } = await admin.from('orcamento_propostas').insert({
      licitacao_id: licitacaoId,
      revisao_numero: lic.revisao_numero ?? 1,
      budget_id_origem: sourceBudgetId,
      desconto_percentual: desconto,
      total_edital: calculo.total_edital,
      valor_calculado: calculo.total_proposta,
      metodo,
      motivo_override: metodo === 'override' ? motivoOverride : null,
      aceitou_mo_estimada: calculo.requer_aceite_mo_estimada,
      criado_por: usuario.id,
      detalhe: {
        modo, bdi, alertas: calculo.alertas, itens: calculo.itens.length, trace_id: traceId,
        desconto_linear: descontoLinear,
        ...(clienteLegado ? { aceite_mo: 'implicito_tela_antiga', valor_enviado_pela_tela: body.valor_proposta ?? null } : {}),
      },
    }).select('id').single();
    if (propErr) throw propErr;
    propostaId = prop.id as string;

    // ---- 4) Orçafascio: copia, confere, ajusta, confere --------------------
    const session = await authenticateOrcafascioWeb(admin, credentialId, {
      callerUserId: usuario.id, traceId, licitacaoId,
    });
    const ctx = await createContext(
      admin, session, credentialId, usuario.id, licitacaoId, traceId,
      () => authenticateOrcafascioWeb(admin, credentialId, {
        callerUserId: usuario.id, forceRefresh: true, traceId, licitacaoId,
      }),
    );

    const { budget_id: novoBudgetId } = await copyBudget(ctx, sourceBudgetId,
      `PROPOSTA READEQUADA ${desconto}% — ${String(lic.titulo ?? '').slice(0, 120)} — rev. ${lic.revisao_numero ?? 1}`);
    budgetCriado = novoBudgetId;
    await admin.from('orcamento_propostas').update({
      status: 'criada', budget_id: novoBudgetId, atualizado_em: new Date().toISOString(),
    }).eq('id', propostaId);

    let copia = null;
    for (const ms of [2000, 3000, 5000]) {
      await esperar(ms);
      copia = await verificarBudgetAbre(ctx, novoBudgetId);
      if (copia.ok) break;
    }
    if (!copia?.ok) {
      return await falhar(502, `A cópia do orçamento não abre no Orçafascio (${copia?.motivo ?? 'sem resposta'}).`,
        { verificacao_copia: copia });
    }

    let ajuste;
    try {
      ajuste = await ajustarValorEstrito(ctx, novoBudgetId, valorAlvo, { tipo: descontoLinear ? 4 : 3 });
    } catch (e) {
      const msg = e instanceof Error ? e.message : String(e);
      return await falhar(502, msg, { etapa: 'ajustar_valor' });
    }

    let final = null;
    for (const ms of [2000, 4000, 8000]) {
      await esperar(ms);
      final = await verificarBudgetAbre(ctx, novoBudgetId);
      if (final.ok) break;
    }
    if (!final?.ok) {
      return await falhar(502,
        `O ajuste foi aceito, mas o orçamento não abre depois dele (${final?.motivo ?? 'sem resposta'}).`,
        { verificacao_final: final, ajuste_location: ajuste.location });
    }

    // ---- 5) Só agora vincula ------------------------------------------------
    // O valor gravado é o total que o Orçafascio mostra depois do ajuste, para
    // o OrçaPav e o Orçafascio exibirem o mesmo número.
    const valorReal = ajuste.total_depois ?? valorAlvo;
    await admin.from('orcamento_propostas').update({
      status: 'verificada',
      valor_aplicado: valorReal,
      detalhe: {
        modo, bdi, alertas: calculo.alertas, itens: calculo.itens.length, trace_id: traceId,
        url_final: final.url_final, ajuste_location: ajuste.location, desconto_linear: descontoLinear,
        tipo_ajuste_orcafascio: descontoLinear ? 'Ajuste RDC' : 'Somente Preços',
        valor_alvo: valorAlvo, total_orcafascio_antes: ajuste.total_antes, total_orcafascio_depois: ajuste.total_depois,
        passadas_ajuste: ajuste.passos.filter((p) => p.passo === 2).length,
        ...(clienteLegado ? { aceite_mo: 'implicito_tela_antiga' } : {}),
      },
      atualizado_em: new Date().toISOString(),
    }).eq('id', propostaId);

    const { error: updErr } = await admin.from('licitacoes').update({
      desconto_percentual: desconto,
      valor_proposta_pavcon: valorReal,
      orcafascio_proposta_budget_id: novoBudgetId,
    }).eq('id', licitacaoId);
    if (updErr) throw updErr;

    return jsonResponse({
      ok: true,
      proposta_id: propostaId,
      budget_id: novoBudgetId,
      budget_url: final.url_final,
      source_budget_id: sourceBudgetId,
      total_edital: calculo.total_edital,
      valor_calculado: calculo.total_proposta,
      valor_aplicado: valorReal,
      valor_alvo: valorAlvo,
      metodo,
      desconto_percentual: desconto,
      desconto_efetivo_global_pct: calculo.desconto_efetivo_global_pct,
      desconto_linear: descontoLinear,
      warnings: calculo.alertas,
      trace_id: traceId,
      proximo_passo: 'Abra o link e confira o total. Depois peça a aprovação a outro usuário (admin ou aprovador).',
    });
  } catch (err) {
    if (err instanceof OrcafascioWebError) {
      return await falhar(ERR_AUTH_TO_HTTP[err.code], err.message);
    }
    if (err instanceof OrcafascioV2023Error) {
      return await falhar(502, err.message, { endpoint: err.endpoint });
    }
    if (err instanceof HttpError) {
      return errorResponse(err.status, err.message, { trace_id: traceId });
    }
    console.error(`[cadastrar-proposta] trace=${traceId}`, err);
    return await falhar(500, 'Erro interno ao gerar a proposta. Informe o código de rastreio ao suporte.');
  } finally {
    if (lockAdquirido) {
      await admin.rpc('liberar_operacao', { p_licitacao_id: licitacaoId, p_operacao: OPERACAO });
    }
  }
});
