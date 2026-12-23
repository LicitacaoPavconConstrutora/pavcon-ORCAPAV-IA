// =============================================================================
// Edge Function: orcafascio-ajustar-total
// =============================================================================
// Força o total do orçamento BASE no Orçafascio a bater com `valor_total_alvo`.
// Útil quando o cadastramento ficou incompleto (composições próprias em branco,
// codes descontinuados) e o total ficou abaixo do que o edital pede. Aplica o
// "Ajustar valor" do Orçafascio — fator linear sobre todos os itens não-zero.
//
// LIMITAÇÃO: ajuste é proporcional. Composições com R$ 0,00 continuam R$ 0,00.
// Composições com preço inflam pelo fator. Total bate, distribuição imperfeita.
// Pra estrutura correta, ainda precisa popular os sub-itens das composições.
//
// Body:
//   { licitacao_id, credential_id, valor_total_alvo }
//   { licitacao_id, credential_id, modo: 'teto_orgao' }  ← agente: inicial ≤ valor do órgão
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
  createContext,
  lerListaDeItensJson,
  OrcafascioV2023Error,
} from '../_shared/orcafascio-web-v2023.ts';
import { lerOrcamentoInicial } from '../_shared/proposta-sobre-inicial.ts';

interface RequestBody {
  licitacao_id?: string;
  credential_id?: string;
  valor_total_alvo?: number;
  /** 'teto_orgao': traz a proposta inicial para ≤ valor do órgão (alvo calculado aqui). */
  modo?: 'teto_orgao';
  trace_id?: string;
}

Deno.serve(async (req: Request) => {
  const cors = handleCorsPreflight(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse(405, 'Use POST.');

  let body: RequestBody;
  try { body = await req.json(); } catch { return errorResponse(400, 'JSON inválido.'); }

  const licitacaoId = body.licitacao_id?.trim();
  const credentialId = body.credential_id?.trim();
  // modo 'teto_orgao': o agente traz a proposta inicial para dentro do valor
  // do órgão (o alvo é o total do edital, calculado aqui). Qualquer editor da
  // licitação pode; o "forçar total" livre continua só para administrador.
  const tetoOrgao = body.modo === 'teto_orgao';
  let valorAlvo = tetoOrgao ? 1 : body.valor_total_alvo;

  if (!licitacaoId) return errorResponse(400, 'licitacao_id é obrigatório.');
  if (!credentialId) return errorResponse(400, 'credential_id é obrigatório.');
  if (!Number.isFinite(valorAlvo) || (valorAlvo as number) <= 0) {
    return errorResponse(400, `valor_total_alvo inválido: ${valorAlvo}`);
  }

  const traceId = crypto.randomUUID();
  let admin = getServiceRoleClient(null, traceId);

  try {
    // Muda o preço de todos os itens do orçamento base: só administrador.
    const user = await requireActiveUser(req, tetoOrgao ? ['admin', 'orcamentista'] : ['admin']);
    admin = getServiceRoleClient(user.id, traceId);

    // ---- 1) Carrega licitação + budget_id ----------------------------------
    const { data: lic, error: licErr } = await admin
      .from('licitacoes')
      .select('id, status, titulo, criado_por, orcafascio_orcamento_base_id')
      .eq('id', licitacaoId)
      .maybeSingle();
    if (licErr || !lic) return errorResponse(404, 'Licitação não encontrada.');
    assertPodeEditarLicitacao(user, lic);
    if (lic.status !== 'fase1_concluida') {
      return errorResponse(409, `Só é possível ajustar o orçamento base antes da aprovação (status atual: "${lic.status}").`);
    }

    // O total do orçamento base nunca passa do total do edital.
    const { data: comps } = await admin
      .from('composicoes_extraidas')
      .select('preco_total')
      .eq('licitacao_id', licitacaoId)
      .eq('tipo_linha', 'servico');
    const totalEdital = Math.round((comps ?? []).reduce((s, c) => s + Number(c.preco_total ?? 0), 0) * 100) / 100;
    if (tetoOrgao) {
      if (!(totalEdital > 0)) return errorResponse(422, 'Não achei o valor do órgão (planilha do edital sem valores).');
      valorAlvo = totalEdital;
    }
    if ((valorAlvo as number) > totalEdital + 0.005) {
      return errorResponse(422, `Valor alvo (R$ ${(valorAlvo as number).toFixed(2)}) acima do total do edital (R$ ${totalEdital.toFixed(2)}).`);
    }

    const budgetId = lic.orcafascio_orcamento_base_id;
    if (!budgetId) {
      return errorResponse(
        422,
        'orcafascio_orcamento_base_id não preenchido. Cadastre o orçamento primeiro.',
      );
    }

    // ---- 2) Autentica Orçafascio web ---------------------------------------
    const session = await authenticateOrcafascioWeb(admin, credentialId, {
      callerUserId: user.id,
      traceId,
      licitacaoId,
    });
    const ctx = await createContext(
      admin, session, credentialId, user.id, licitacaoId, traceId,
      () => authenticateOrcafascioWeb(admin, credentialId, {
        callerUserId: user.id,
        forceRefresh: true,
        traceId,
        licitacaoId,
      }),
    );

    // ---- 3) Aplica ajustarValor --------------------------------------------
    // Parte descontável (sem MO) da proposta inicial: a 1ª passada já acerta.
    const inicial = lerOrcamentoInicial(
      await lerListaDeItensJson(ctx, budgetId) as Parameters<typeof lerOrcamentoInicial>[0],
    );
    if (tetoOrgao && inicial.total_com_bdi <= (valorAlvo as number) + 0.004) {
      return jsonResponse({
        ok: true, ja_estava_dentro: true, budget_id: budgetId,
        total_antes: inicial.total_com_bdi, total_depois: inicial.total_com_bdi, valor_orgao: valorAlvo, trace_id: traceId,
      });
    }
    const ajuste = await ajustarValorEstrito(ctx, budgetId, valorAlvo as number, {
      descontavel: inicial.total_com_bdi - inicial.mo_com_bdi,
      teto: tetoOrgao,
    });
    {
      const { data: l2 } = await admin.from('licitacoes').select('cadastro_resumo').eq('id', licitacaoId).maybeSingle();
      await admin.from('licitacoes').update({
        cadastro_resumo: {
          ...((l2?.cadastro_resumo as Record<string, unknown> | null) ?? {}),
          total_orcafascio_com_bdi: ajuste.total_depois,
          ajustado_ao_orgao_em: tetoOrgao ? new Date().toISOString() : undefined,
        },
      }).eq('id', licitacaoId);
    }
    await admin.rpc('registrar_evento_orcamento', {
      p_licitacao_id: licitacaoId,
      p_acao: 'forcar_total_orcamento_base',
      p_usuario_id: user.id,
      p_valor_anterior: null,
      p_valor_novo: { valor_total_alvo: valorAlvo, budget_id: budgetId, modo: tetoOrgao ? 'teto_orgao' : 'livre', total_antes: ajuste.total_antes, total_depois: ajuste.total_depois },
      p_motivo: null,
      p_trace_id: traceId,
    });

    return jsonResponse({
      ok: true,
      budget_id: budgetId,
      budget_url: `https://app.orcafascio.com/orc/orcamentos/${budgetId}`,
      valor_alvo_aplicado: valorAlvo,
      total_antes: ajuste.total_antes,
      total_depois: ajuste.total_depois,
      trace_id: traceId,
      proximo_passo:
        'Abre o orçamento no Orçafascio pra conferir. Total bate com o alvo; ' +
        'a distribuição interna foi escalada linearmente — itens em branco continuam zerados.',
    });
  } catch (err) {
    if (err instanceof OrcafascioWebError) {
      return errorResponse(502, `Auth Orçafascio falhou: ${err.message}`, { code: err.code });
    }
    if (err instanceof OrcafascioV2023Error) {
      return errorResponse(502, `ajustarValor falhou: ${err.message}`, err.details);
    }
    if (err instanceof HttpError) {
      return errorResponse(err.status, err.message, { trace_id: traceId });
    }
    console.error(`[ajustar-total] trace=${traceId}`, err);
    return errorResponse(500, 'Erro interno ao ajustar o total.', { trace_id: traceId });
  }
});
