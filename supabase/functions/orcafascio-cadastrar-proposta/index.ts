// =============================================================================
// Edge Function: orcafascio-cadastrar-proposta
// =============================================================================
// Cria a PROPOSTA READEQUADA no Orçafascio a partir da PROPOSTA INICIAL
// (o orçamento base cadastrado no Orçafascio, Passo 2):
//   1. lê os itens da proposta inicial no Orçafascio e calcula a prévia
//      (proposta-sobre-inicial.ts): desconto só no que não é mão de obra, com a
//      MO que o próprio Orçafascio separa; { previa: true } para só aqui;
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
//     previa?: boolean,                // só calcula, não grava nada
//     valor_alvo?: number,             // chegar a um valor (ex.: lance final)
//     desconto_linear?: boolean,       // edital exige desconto linear → Ajuste RDC
//     valor_override?: number,         // só admin, com motivo, ≤ total do edital
//     motivo_override?: string,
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
  lerListaDeItensJson,
  OrcafascioV2023Error,
  verificarBudgetAbre,
} from '../_shared/orcafascio-web-v2023.ts';
import {
  calcularSobreInicial,
  compararComEdital,
  descontoParaValor,
  lerOrcamentoInicial,
} from '../_shared/proposta-sobre-inicial.ts';

interface RequestBody {
  licitacao_id?: string;
  credential_id?: string;
  desconto_percentual?: number;
  /** Só calcula a prévia sobre a proposta inicial; não grava nada. */
  previa?: boolean;
  /** Valor que a proposta deve atingir (ex.: lance final). */
  valor_alvo?: number;
  aceitar_mo_estimada?: boolean;
  /** Edital exige desconto linear: desconto sobre o preço inteiro, MO inclusive,
   * e Ajuste RDC (tipo 4) no Orçafascio. Sem isso: "Somente Preços" (tipo 3). */
  desconto_linear?: boolean;
  valor_override?: number;
  motivo_override?: string;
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

    // ---- 2) Proposta inicial = orçamento base no Orçafascio ---------------
    // A readequada parte do que está cadastrado no Orçafascio (não da planilha
    // do edital): o desconto incide sobre esses preços e a MO é a que o próprio
    // Orçafascio separa em cada item, a mesma que "Somente Preços" preserva.
    const session = await authenticateOrcafascioWeb(admin, credentialId, {
      callerUserId: usuario.id, traceId, licitacaoId,
    });
    const ctx = await createContext(
      admin, session, credentialId, usuario.id, licitacaoId, traceId,
      () => authenticateOrcafascioWeb(admin, credentialId, {
        callerUserId: usuario.id, forceRefresh: true, traceId, licitacaoId,
      }),
    );
    const inicial = lerOrcamentoInicial(
      await lerListaDeItensJson(ctx, sourceBudgetId) as Parameters<typeof lerOrcamentoInicial>[0],
    );
    if (inicial.itens.length === 0 || !(inicial.total_com_bdi > 0)) {
      return errorResponse(422, 'O orçamento base (proposta inicial) está vazio no Orçafascio. Cadastre o orçamento de novo.');
    }

    // Proposta inicial × valor do órgão (planilha do edital). Não bloqueia:
    // mostra o que está acima para a engenharia ajustar no Orçafascio.
    const { data: itensEdital, error: edErr } = await admin
      .from('composicoes_extraidas')
      .select('item_codigo, descricao, quantidade, preco_unitario_com_bdi, preco_total')
      .eq('licitacao_id', licitacaoId)
      .eq('tipo_linha', 'servico');
    if (edErr) throw edErr;
    const comparacao = compararComEdital(inicial, itensEdital ?? []);

    // Valor que se quer atingir (ex.: lance final): vira o percentual exato.
    const valorDesejado = body.valor_alvo != null ? Math.round(Number(body.valor_alvo) * 100) / 100 : null;
    let pct = desconto;
    if (valorDesejado != null) {
      const p = Number.isFinite(valorDesejado) ? descontoParaValor(inicial, valorDesejado, descontoLinear) : null;
      if (p == null) {
        return errorResponse(422,
          `Não dá para chegar a R$ ${valorDesejado.toFixed(2)} partindo da proposta inicial de R$ ${inicial.total_com_bdi.toFixed(2)}` +
          (descontoLinear ? '.' : ' sem mexer na mão de obra.'));
      }
      pct = p;
    }
    const calculo = calcularSobreInicial(inicial, pct, { linear: descontoLinear });

    if (body.previa === true) {
      return jsonResponse({
        ok: true,
        previa: true,
        source_budget_id: sourceBudgetId,
        total_inicial: calculo.total_inicial,
        total_proposta: valorDesejado ?? calculo.total_proposta,
        total_previa_itens: calculo.total_proposta,
        economia: Math.round((calculo.total_inicial - (valorDesejado ?? calculo.total_proposta)) * 100) / 100,
        desconto_percentual: pct,
        desconto_efetivo_global_pct: calculo.desconto_efetivo_global_pct,
        mo_com_bdi: calculo.mo_com_bdi,
        descontavel_com_bdi: calculo.descontavel_com_bdi,
        itens: calculo.itens,
        comparacao_edital: comparacao,
        trace_id: traceId,
      });
    }

    let valorAlvo = valorDesejado ?? calculo.total_proposta;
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
    if (valorAlvo > calculo.total_inicial) {
      return errorResponse(422,
        `Valor da proposta (R$ ${valorAlvo.toFixed(2)}) acima da proposta inicial (R$ ${calculo.total_inicial.toFixed(2)}).`);
    }
    // Percentual com até 2 casas e sem valor fixo: "Descontar X%" do próprio
    // Orçafascio (uma passada, o que o orçamentista faria na mão). Valor fixo
    // (lance, override) ou % com mais casas: valor absoluto, em passadas.
    const usarPct = metodo === 'calculado' && valorDesejado == null &&
      Math.abs(pct * 100 - Math.round(pct * 100)) < 1e-6;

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
      total_edital: calculo.total_inicial,
      valor_calculado: calculo.total_proposta,
      metodo,
      motivo_override: metodo === 'override' ? motivoOverride : null,
      aceitou_mo_estimada: false,
      criado_por: usuario.id,
      detalhe: {
        base_calculo: 'proposta_inicial_orcafascio', itens: calculo.itens.length, trace_id: traceId,
        desconto_linear: descontoLinear, desconto_aplicado_pct: pct, valor_desejado: valorDesejado,
        total_inicial: calculo.total_inicial, mo_com_bdi: calculo.mo_com_bdi,
        total_edital_orgao: comparacao.total_edital, inicial_acima_do_orgao: comparacao.acima_do_orgao,
      },
    }).select('id').single();
    if (propErr) throw propErr;
    propostaId = prop.id as string;

    // ---- 4) Orçafascio: copia, confere, ajusta, confere --------------------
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
      ajuste = usarPct
        ? await ajustarValorEstrito(ctx, novoBudgetId, 0, { pct, tipo: descontoLinear ? 4 : 3 })
        : await ajustarValorEstrito(ctx, novoBudgetId, valorAlvo, {
          tipo: descontoLinear ? 4 : 3, descontavel: calculo.descontavel_com_bdi,
        });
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
        base_calculo: 'proposta_inicial_orcafascio', itens: calculo.itens.length, trace_id: traceId,
        desconto_aplicado_pct: pct, modo_ajuste: usarPct ? 'percentual' : 'valor', previa: calculo.total_proposta,
        url_final: final.url_final, ajuste_location: ajuste.location, desconto_linear: descontoLinear,
        tipo_ajuste_orcafascio: descontoLinear ? 'Ajuste RDC' : 'Somente Preços',
        valor_alvo: valorAlvo, total_orcafascio_antes: ajuste.total_antes, total_orcafascio_depois: ajuste.total_depois,
        passadas_ajuste: ajuste.passos.filter((p) => p.passo === 2).length,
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
      total_inicial: calculo.total_inicial,
      valor_calculado: calculo.total_proposta,
      valor_aplicado: valorReal,
      valor_alvo: valorAlvo,
      metodo,
      desconto_percentual: desconto,
      desconto_aplicado_pct: pct,
      desconto_efetivo_global_pct: calculo.total_inicial > 0
        ? Math.round(((calculo.total_inicial - valorReal) / calculo.total_inicial) * 10000) / 100 : 0,
      desconto_linear: descontoLinear,
      warnings: [
        ...(comparacao.acima_do_orgao
          ? [`A proposta inicial está R$ ${comparacao.diferenca.toFixed(2)} acima do valor do órgão (R$ ${comparacao.total_edital.toFixed(2)}). Confira os itens marcados.`]
          : []),
        ...(valorReal > comparacao.total_edital + 0.005
          ? [`A proposta (R$ ${valorReal.toFixed(2)}) ficou acima do valor do órgão (R$ ${comparacao.total_edital.toFixed(2)}).`]
          : []),
        ...(Math.abs(valorReal - calculo.total_proposta) > 0.01 && metodo === 'calculado' && valorDesejado == null
          ? [`Prévia do OrçaPav: ${calculo.total_proposta.toFixed(2)}; o Orçafascio fechou em ${valorReal.toFixed(2)} (arredondamento insumo a insumo). Vale o do Orçafascio.`]
          : []),
      ],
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
