// =============================================================================
// Edge Function: extracao-edital (extração por blocos de páginas)
// =============================================================================
// Por que mudou (dez/2026): o PDF inteiro ia numa chamada só ao Gemini, que
// batia no teto de 65.536 tokens de saída e cortava a planilha no meio — o
// caso Igarapé São Joaquim (R$ 40,1 mi) saiu como R$ 21,2 mi, e a continuação
// nunca rodava (exigia < 260 s; a chamada levava 307–361 s).
//
// Pipeline:
//   1. Chamada do usuário: valida permissão/estado, cria extracoes_ocr, divide
//      cada PDF em blocos de PAGINAS_POR_BLOCO páginas (extracao_blocos) e
//      responde 202.
//   2. Em segundo plano, até TRABALHADORES blocos em paralelo: recorta as
//      páginas (pdf-lib) e manda só elas ao modelo (prompt v4). Bloco cortado
//      por limite de tokens é dividido em dois e refeito; bloco de 1 página
//      cortado fica "parcial" (e a conferência acusa).
//   3. Perto do limite de tempo da invocação, a função chama a si mesma
//      ({ continuar_extracao_id }) para seguir com os blocos pendentes.
//   4. Sem blocos pendentes: consolida (consolidar.ts), confere somas de
//      grupos e total geral, grava tudo numa transação (gravar_itens_orcamento)
//      e manda a licitação para revisão humana — com a extração marcada como
//      INCOMPLETA quando os números não fecham.
// =============================================================================

import { PDFDocument } from 'https://esm.sh/pdf-lib@1.17.1';
import { handleCorsPreflight } from '../_shared/cors.ts';
import { errorResponse, jsonResponse } from '../_shared/json.ts';
import {
  assertPodeEditarLicitacao,
  getServiceRoleClient,
  HttpError,
  requireActiveUser,
} from '../_shared/supabase.ts';
import { callGemini } from '../_shared/gemini.ts';
import { callClaude } from '../_shared/anthropic.ts';
import { instrucaoBloco, PROMPT_VERSION, SYSTEM_PROMPT } from './prompt-v4.ts';
import { type BlocoResultado, consolidarBlocos, stripCodeFences } from './consolidar.ts';

type Admin = ReturnType<typeof getServiceRoleClient>;

const GEMINI_MODEL = Deno.env.get('GEMINI_EXTRACAO_MODEL') ?? 'gemini-2.5-pro';
// Claude Sonnet 5.5 (mesma escolha do main, commit 880c37a): o Sonnet 4.5
// (claude-sonnet-4-5-20250929) foi aposentado em 30/11/2026 e devolvia 404.
// Configurável por variável para não depender de redeploy. Sem temperature:
// o Sonnet 5.5 recusa o parâmetro com 400.
const CLAUDE_MODEL = Deno.env.get('CLAUDE_EXTRACAO_MODEL') ?? 'claude-sonnet-5-5';

const PAGINAS_POR_BLOCO = Number(Deno.env.get('EXTRACAO_PAGINAS_POR_BLOCO') ?? 6);
const TRABALHADORES = 3;
const GEMINI_MAX_OUTPUT_TOKENS = 65536;
const GEMINI_THINKING_BUDGET = 2048;
const CLAUDE_MAX_TOKENS = 32000;
const MAX_TENTATIVAS_BLOCO = 3;
// Não começa bloco novo depois disto (a invocação vive ~400 s).
const PRAZO_NOVO_BLOCO_MS = 200_000;
const VALID_START_STATUSES = new Set(['rascunho', 'aguardando_extracao', 'erro']);

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SERVICE_KEY = Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

interface RequestBody {
  licitacao_id?: string;
  arquivo_id?: string;
  provider?: 'gemini' | 'anthropic';
  /** Uso interno: continuação disparada pela própria função. */
  continuar_extracao_id?: string;
}

interface Contexto {
  admin: Admin;
  extracaoId: string;
  licitacaoId: string;
  usuarioId: string;
  provider: 'gemini' | 'anthropic';
  apiKey: string;
  traceId: string;
  inicio: number;
}

function uint8ToBase64(bytes: Uint8Array): string {
  const chunkSize = 0x8000;
  let binary = '';
  for (let i = 0; i < bytes.length; i += chunkSize) {
    binary += String.fromCharCode(...bytes.subarray(i, i + chunkSize));
  }
  return btoa(binary);
}

function iguaisTempoConstante(a: string, b: string): boolean {
  if (a.length !== b.length || a.length === 0) return false;
  let r = 0;
  for (let i = 0; i < a.length; i++) r |= a.charCodeAt(i) ^ b.charCodeAt(i);
  return r === 0;
}

function emSegundoPlano(p: Promise<unknown>) {
  // @ts-ignore EdgeRuntime é global do Supabase Edge Runtime
  if (typeof EdgeRuntime !== 'undefined') EdgeRuntime.waitUntil(p);
  else p.catch((e) => console.error('[extracao-edital] bg', e));
}

async function lerChave(admin: Admin, provider: 'gemini' | 'anthropic', usuarioId: string): Promise<string> {
  const { data: creds, error } = await admin
    .from('api_credentials')
    .select('id, vault_secret_id, escopo, owner_id')
    .eq('provider', provider)
    .eq('ativo', true)
    .order('escopo', { ascending: true });
  if (error) throw new HttpError(500, `Falha ao listar credenciais ${provider}.`);
  const cred = creds?.find((c) => c.escopo === 'organizacional' || c.owner_id === usuarioId);
  if (!cred) throw new HttpError(422, `Nenhuma credencial ${provider} ativa cadastrada.`);
  const { data: key, error: vErr } = await admin.rpc('read_vault_secret', { p_secret_id: cred.vault_secret_id });
  if (vErr || typeof key !== 'string' || !key) throw new HttpError(500, `Vault não retornou a chave ${provider}.`);
  return key;
}

// -----------------------------------------------------------------------------
// PDFs: download + recorte de páginas (cache por invocação)
// -----------------------------------------------------------------------------
const cachePdf = new Map<string, Promise<PDFDocument>>();

async function carregarPdf(admin: Admin, arquivoId: string): Promise<PDFDocument> {
  if (!cachePdf.has(arquivoId)) {
    cachePdf.set(arquivoId, (async () => {
      const { data: arq, error } = await admin
        .from('licitacao_arquivos')
        .select('storage_bucket, storage_path, filename_original')
        .eq('id', arquivoId)
        .single();
      if (error || !arq) throw new Error('Arquivo da licitação não encontrado.');
      const { data: blob, error: dlErr } = await admin.storage.from(arq.storage_bucket).download(arq.storage_path);
      if (dlErr || !blob) throw new Error(`Falha ao baixar "${arq.filename_original}": ${dlErr?.message ?? 'sem dado'}`);
      return await PDFDocument.load(new Uint8Array(await blob.arrayBuffer()), { ignoreEncryption: true });
    })());
  }
  return await cachePdf.get(arquivoId)!;
}

async function recortarPaginas(admin: Admin, arquivoId: string, inicio: number, fim: number): Promise<string> {
  const origem = await carregarPdf(admin, arquivoId);
  const novo = await PDFDocument.create();
  const indices = Array.from({ length: fim - inicio + 1 }, (_, i) => inicio - 1 + i);
  const paginas = await novo.copyPages(origem, indices);
  for (const p of paginas) novo.addPage(p);
  return uint8ToBase64(await novo.save());
}

// -----------------------------------------------------------------------------
// Parse tolerante
// -----------------------------------------------------------------------------
async function parseResposta(textOriginal: string): Promise<{ obj: Record<string, unknown>; reparado: boolean }> {
  const limpo = stripCodeFences(textOriginal);
  try {
    return { obj: JSON.parse(limpo), reparado: false };
  } catch { /* tenta reparar */ }
  const { jsonrepair } = await import('https://esm.sh/jsonrepair@3.12.0');
  return { obj: JSON.parse(jsonrepair(limpo)), reparado: true };
}

// -----------------------------------------------------------------------------
// Um bloco
// -----------------------------------------------------------------------------
interface Bloco {
  id: number;
  arquivo_id: string;
  arquivo_ordem: number;
  pagina_inicio: number;
  pagina_fim: number;
  total_paginas: number;
  tentativas: number;
}

async function processarBloco(ctx: Contexto, bloco: Bloco, nomesArquivos: Map<string, string>, totalArquivos: number) {
  const { admin } = ctx;
  const pdfB64 = await recortarPaginas(admin, bloco.arquivo_id, bloco.pagina_inicio, bloco.pagina_fim);
  const instrucao = instrucaoBloco({
    paginaInicio: bloco.pagina_inicio,
    paginaFim: bloco.pagina_fim,
    totalPaginas: bloco.total_paginas,
    arquivo: nomesArquivos.get(bloco.arquivo_id) ?? 'PDF',
    arquivoOrdem: bloco.arquivo_ordem,
    totalArquivos,
  });

  let texto: string;
  let cortado: boolean;
  let uso: { entrada: number; saida: number; pensamento: number; custo: number; finish: string | null };
  if (ctx.provider === 'anthropic') {
    const r = await callClaude({
      model: CLAUDE_MODEL,
      apiKey: ctx.apiKey,
      systemPrompt: SYSTEM_PROMPT,
      userContent: [
        { type: 'text', text: instrucao },
        { type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: pdfB64 } },
      ],
      maxTokens: CLAUDE_MAX_TOKENS,
      admin,
      callerUserId: ctx.usuarioId,
      licitacaoId: ctx.licitacaoId,
      traceId: ctx.traceId,
    });
    texto = r.text ?? '';
    const stop = r.stopReason;
    cortado = stop === 'max_tokens';
    uso = { entrada: r.usage.input_tokens ?? 0, saida: r.usage.output_tokens ?? 0, pensamento: 0, custo: r.estimatedCostUsd, finish: stop };
  } else {
    const r = await callGemini({
      model: GEMINI_MODEL,
      apiKey: ctx.apiKey,
      parts: [
        { text: SYSTEM_PROMPT },
        { text: instrucao },
        { inlineData: { mimeType: 'application/pdf', data: pdfB64 } },
      ],
      responseJson: true,
      temperature: 0.1,
      maxOutputTokens: GEMINI_MAX_OUTPUT_TOKENS,
      thinkingBudget: GEMINI_THINKING_BUDGET,
      admin,
      callerUserId: ctx.usuarioId,
      licitacaoId: ctx.licitacaoId,
      traceId: ctx.traceId,
    });
    texto = r.text ?? '';
    cortado = r.finishReason === 'MAX_TOKENS';
    uso = {
      entrada: r.usage.promptTokenCount ?? 0,
      saida: r.usage.candidatesTokenCount ?? 0,
      pensamento: r.usage.thoughtsTokenCount ?? 0,
      custo: r.estimatedCostUsd,
      finish: r.finishReason ?? null,
    };
  }
  const registroUso = {
    finish_reason: uso.finish,
    tokens_input: uso.entrada,
    tokens_output: uso.saida,
    tokens_thinking: uso.pensamento,
    custo_usd: Math.round(uso.custo * 10000) / 10000,
  };

  // Cortado por limite de saída: divide o bloco em dois e refaz cada metade.
  if (cortado && bloco.pagina_fim > bloco.pagina_inicio) {
    const meio = Math.floor((bloco.pagina_inicio + bloco.pagina_fim) / 2);
    const base = { extracao_id: ctx.extracaoId, arquivo_id: bloco.arquivo_id, arquivo_ordem: bloco.arquivo_ordem, total_paginas: bloco.total_paginas };
    const { error } = await admin.from('extracao_blocos').insert([
      { ...base, pagina_inicio: bloco.pagina_inicio, pagina_fim: meio },
      { ...base, pagina_inicio: meio + 1, pagina_fim: bloco.pagina_fim },
    ]);
    if (error) throw new Error(`Falha ao dividir bloco: ${error.message}`);
    await admin.from('extracao_blocos').update({
      status: 'dividido', ...registroUso, concluido_em: new Date().toISOString(),
      erro: 'Resposta cortada por limite de tokens; bloco dividido em dois.',
    }).eq('id', bloco.id);
    return;
  }

  const { obj, reparado } = await parseResposta(texto);
  const itens = Array.isArray(obj.itens) ? obj.itens : [];
  const composicoes = Array.isArray(obj.composicoes_proprias) ? obj.composicoes_proprias : [];
  const parcial = cortado || reparado;
  await admin.from('extracao_blocos').update({
    status: cortado ? 'parcial' : 'ok',
    cabecalho: (obj.cabecalho && typeof obj.cabecalho === 'object') ? obj.cabecalho : null,
    itens,
    composicoes,
    ...registroUso,
    erro: parcial
      ? (cortado ? 'Página única cortada por limite de tokens: itens do fim da página podem faltar.' : 'JSON reparado automaticamente.')
      : null,
    concluido_em: new Date().toISOString(),
  }).eq('id', bloco.id);
}

// -----------------------------------------------------------------------------
// Laço de trabalho: reserva blocos até acabar ou até o prazo da invocação
// -----------------------------------------------------------------------------
async function executar(ctx: Contexto) {
  const { admin, extracaoId } = ctx;
  const { data: arquivos } = await admin
    .from('licitacao_arquivos')
    .select('id, filename_original')
    .eq('licitacao_id', ctx.licitacaoId);
  const nomes = new Map((arquivos ?? []).map((a) => [a.id as string, a.filename_original as string]));
  const totalArquivos = nomes.size || 1;

  // Erro da CONTA do provedor (sem crédito, chave inválida ou sem permissão):
  // repetir não resolve e cada tentativa ainda gasta chamadas. Para tudo no
  // primeiro e diz ao usuário o que fazer. Visto em 22/12/2026: o Gemini
  // respondeu 402 para todos os 48 blocos da Várzea.
  let erroDeConta: string | null = null;
  const trabalhador = async () => {
    while (!erroDeConta && Date.now() - ctx.inicio < PRAZO_NOVO_BLOCO_MS) {
      const { data: b, error } = await admin.rpc('reservar_bloco_extracao', { p_extracao_id: extracaoId, p_travado_min: 7 });
      if (error) throw new Error(`Falha ao reservar bloco: ${error.message}`);
      const bloco = b as Bloco | null;
      if (!bloco || bloco.id == null) return;
      try {
        await processarBloco(ctx, bloco, nomes, totalArquivos);
      } catch (e) {
        const msg = e instanceof Error ? e.message : String(e);
        const st = (e as { status?: number }).status ?? 0;
        if (st === 401 || st === 402 || st === 403) {
          const nome = ctx.provider === 'anthropic' ? 'Claude (Anthropic)' : 'Gemini (Google)';
          erroDeConta = st === 402
            ? `A API do ${nome} recusou por falta de crédito ou cobrança (HTTP 402). ` +
              (ctx.provider === 'anthropic'
                ? 'Adicione crédito no console da Anthropic'
                : 'Adicione crédito ou reative a cobrança em aistudio.google.com → Billing') +
              ' e extraia de novo. Nenhuma página foi gravada.'
            : `A API do ${nome} recusou a chave (HTTP ${st}). Confira a chave cadastrada no OrçaPav e extraia de novo.`;
          await admin.from('extracao_blocos').update({ status: 'falha', erro: erroDeConta.slice(0, 1000) })
            .eq('extracao_id', extracaoId).in('status', ['pendente', 'processando']);
          return;
        }
        const limite = st === 429 || st >= 500;
        const esgotou = bloco.tentativas >= MAX_TENTATIVAS_BLOCO;
        console.error(`[extracao-edital] bloco ${bloco.id} p${bloco.pagina_inicio}-${bloco.pagina_fim}: ${msg}`);
        await admin.from('extracao_blocos').update({
          status: esgotou ? 'falha' : 'pendente',
          erro: msg.slice(0, 1000),
        }).eq('id', bloco.id);
        if (limite && !esgotou) await new Promise((r) => setTimeout(r, 20_000));
      }
      await atualizarProgresso(admin, extracaoId);
    }
  };
  await Promise.all(Array.from({ length: TRABALHADORES }, trabalhador));
  if (erroDeConta) {
    await atualizarProgresso(admin, extracaoId);
    throw new Error(erroDeConta);
  }

  const { data: blocos } = await admin
    .from('extracao_blocos')
    .select('status')
    .eq('extracao_id', extracaoId);
  const pendentes = (blocos ?? []).filter((b) => b.status === 'pendente').length;
  const processando = (blocos ?? []).filter((b) => b.status === 'processando').length;

  if (pendentes > 0) {
    await continuarEmNovaInvocacao(ctx);
    return;
  }
  if (processando > 0) return; // outra invocação termina e consolida
  await consolidar(ctx);
}

async function atualizarProgresso(admin: Admin, extracaoId: string) {
  const { data } = await admin.from('extracao_blocos').select('status, pagina_inicio, pagina_fim').eq('extracao_id', extracaoId);
  const ativos = (data ?? []).filter((b) => b.status !== 'dividido');
  const conta = (s: string) => ativos.filter((b) => b.status === s).length;
  await admin.from('extracoes_ocr').update({
    heartbeat_em: new Date().toISOString(),
    progresso: {
      fase: 'extraindo_blocos',
      blocos_total: ativos.length,
      blocos_concluidos: conta('ok') + conta('parcial'),
      blocos_com_falha: conta('falha'),
      blocos_pendentes: conta('pendente') + conta('processando'),
    },
  }).eq('id', extracaoId);
}

async function continuarEmNovaInvocacao(ctx: Contexto) {
  const resp = await fetch(`${SUPABASE_URL}/functions/v1/extracao-edital`, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${SERVICE_KEY}`,
      apikey: SERVICE_KEY,
      'Content-Type': 'application/json',
      'x-pavcon-trace': ctx.traceId,
    },
    body: JSON.stringify({ continuar_extracao_id: ctx.extracaoId }),
  });
  await resp.body?.cancel();
  if (!resp.ok) {
    throw new Error(`Não consegui encadear a próxima etapa da extração (HTTP ${resp.status}).`);
  }
}

// -----------------------------------------------------------------------------
// Consolidação e gravação
// -----------------------------------------------------------------------------
async function consolidar(ctx: Contexto) {
  const { admin, extracaoId, licitacaoId } = ctx;
  // Só uma invocação consolida.
  const { data: criadoEm, error: lockErr } = await admin.rpc('iniciar_consolidacao_extracao', { p_extracao_id: extracaoId });
  if (lockErr) throw new Error(`Falha ao iniciar consolidação: ${lockErr.message}`);
  if (!criadoEm) return;

  const { data: blocos, error } = await admin
    .from('extracao_blocos')
    .select('status, arquivo_ordem, pagina_inicio, pagina_fim, cabecalho, itens, composicoes, erro, tokens_input, tokens_output, tokens_thinking, custo_usd')
    .eq('extracao_id', extracaoId);
  if (error) throw new Error(`Falha ao ler blocos: ${error.message}`);

  const falhos = (blocos ?? []).filter((b) => b.status === 'falha');
  if (falhos.length > 0) {
    const paginas = falhos.map((b) => `${b.pagina_inicio}-${b.pagina_fim}`).join(', ');
    throw new Error(
      `Não foi possível extrair as páginas ${paginas} depois de ${MAX_TENTATIVAS_BLOCO} tentativas ` +
      `(${falhos[0].erro ?? 'sem detalhe'}). Nada foi gravado para não deixar o orçamento incompleto; tente de novo.`,
    );
  }

  const validos = (blocos ?? []).filter((b) => b.status === 'ok' || b.status === 'parcial') as BlocoResultado[] & Array<{ status: string; erro: string | null }>;
  const c = consolidarBlocos(validos);
  const parciais = (blocos ?? []).filter((b) => b.status === 'parcial');
  if (parciais.length > 0) {
    c.validacao.incompleta = true;
    c.validacao.motivos.push(
      `Página(s) ${parciais.map((b) => b.pagina_inicio).join(', ')} com resposta cortada por limite de tokens — itens do fim dessas páginas podem faltar.`,
    );
  }

  const somaUso = (k: 'tokens_input' | 'tokens_output' | 'tokens_thinking') =>
    (blocos ?? []).reduce((s, b) => s + Number(b[k] ?? 0), 0);
  const custo = (blocos ?? []).reduce((s, b) => s + Number(b.custo_usd ?? 0), 0);

  const { error: gravErr } = await admin.rpc('gravar_itens_orcamento', {
    p_licitacao_id: licitacaoId,
    p_extracao_id: extracaoId,
    p_itens: c.itens,
  });
  if (gravErr) throw new Error(`Falha ao gravar itens: ${gravErr.message}`);

  // Totais e BDI do edital só preenchem campos vazios (nunca sobrescrevem o que
  // o orçamentista já informou).
  const { data: lic } = await admin.from('licitacoes')
    .select('valor_total_edital, bdi_referencia_edital').eq('id', licitacaoId).single();
  const patch: Record<string, unknown> = {};
  const bdi = Number(c.cabecalho.bdi_percentual);
  if (lic?.bdi_referencia_edital == null && Number.isFinite(bdi) && bdi > 0 && bdi <= 100) patch.bdi_referencia_edital = bdi;
  if (lic?.valor_total_edital == null && c.validacao.total_edital_com_bdi) patch.valor_total_edital = c.validacao.total_edital_com_bdi;
  if (Object.keys(patch).length > 0) await admin.from('licitacoes').update(patch).eq('id', licitacaoId);

  // Mesmo formato que a tela de revisão já lê (ExtractedItem).
  const json = {
    cabecalho: c.cabecalho,
    itens: c.itens.map((i) => ({
      item_codigo: i.item_codigo,
      nivel: i.item_nivel,
      pai: i.item_pai_codigo,
      tipo: i.tipo_linha,
      codigo: i.codigo,
      fonte: i.fonte,
      descricao: i.descricao,
      unidade: i.unidade,
      quantidade: i.quantidade,
      preco_unitario_sem_bdi: i.preco_unitario_sem_bdi,
      preco_unitario_com_bdi: i.preco_unitario_com_bdi,
      preco_total: i.preco_total,
      ...(i.subitens.length > 0 ? { composicao_propria: { itens: i.subitens } } : {}),
    })),
  };
  const avisos = [...c.validacao.motivos, ...c.avisos];
  const { error: doneErr } = await admin.from('extracoes_ocr').update({
    status: 'sucesso',
    json_extraido: json,
    tokens_input: somaUso('tokens_input'),
    tokens_output: somaUso('tokens_output') + somaUso('tokens_thinking'),
    custo_usd: Math.round(custo * 10000) / 10000,
    duracao_ms: Date.now() - new Date(criadoEm as string).getTime(),
    concluido_em: new Date().toISOString(),
    validacao: c.validacao,
    progresso: { fase: 'concluida', blocos_total: validos.length },
    erro_detalhe: avisos.length > 0 ? `[conferência] ${avisos.join(' | ')}`.slice(0, 4000) : null,
  }).eq('id', extracaoId);
  if (doneErr) throw new Error(`Falha ao concluir extração: ${doneErr.message}`);

  await admin.from('licitacoes').update({ status: 'extracao_concluida' }).eq('id', licitacaoId);
  await admin.from('licitacoes').update({ status: 'aguardando_revisao_humana' }).eq('id', licitacaoId);
  console.log(`[extracao-edital] OK extracao=${extracaoId} itens=${c.itens.length} incompleta=${c.validacao.incompleta}`);
}

async function falhar(admin: Admin, extracaoId: string, licitacaoId: string, err: unknown) {
  const msg = err instanceof Error ? err.message : String(err);
  console.error(`[extracao-edital] FALHOU extracao=${extracaoId}: ${msg}`);
  await admin.from('extracoes_ocr').update({
    status: 'falha', erro_detalhe: msg.slice(0, 4000), concluido_em: new Date().toISOString(),
  }).eq('id', extracaoId).eq('status', 'processando');
  await admin.from('licitacoes').update({ status: 'erro' }).eq('id', licitacaoId).eq('status', 'extraindo');
}

// -----------------------------------------------------------------------------
// Handler
// -----------------------------------------------------------------------------
Deno.serve(async (req: Request) => {
  const cors = handleCorsPreflight(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse(405, 'Use POST.');

  let body: RequestBody;
  try { body = await req.json(); } catch { return errorResponse(400, 'JSON inválido.'); }
  const inicio = Date.now();
  const traceId = req.headers.get('x-pavcon-trace') ?? crypto.randomUUID();

  // ---- Continuação interna --------------------------------------------------
  if (body.continuar_extracao_id) {
    const bearer = (req.headers.get('Authorization') ?? '').replace(/^Bearer\s+/i, '');
    if (!iguaisTempoConstante(bearer, SERVICE_KEY)) return errorResponse(403, 'Proibido.');
    const admin0 = getServiceRoleClient(null, traceId);
    const { data: ex } = await admin0.from('extracoes_ocr')
      .select('id, licitacao_id, llm_provider, status, created_at')
      .eq('id', body.continuar_extracao_id).maybeSingle();
    if (!ex || ex.status !== 'processando') return jsonResponse({ ok: true, ignorado: true }, 202);
    const { data: lic } = await admin0.from('licitacoes').select('criado_por').eq('id', ex.licitacao_id).single();
    const usuarioId = (lic?.criado_por as string) ?? '';
    const admin = getServiceRoleClient(usuarioId || null, traceId);
    const provider = ex.llm_provider === 'anthropic' ? 'anthropic' : 'gemini';
    emSegundoPlano((async () => {
      try {
        const apiKey = await lerChave(admin, provider, usuarioId);
        await executar({ admin, extracaoId: ex.id, licitacaoId: ex.licitacao_id, usuarioId, provider, apiKey, traceId, inicio });
      } catch (e) {
        await falhar(admin, ex.id, ex.licitacao_id, e);
      }
    })());
    return jsonResponse({ ok: true, extracao_id: ex.id }, 202);
  }

  // ---- Início pelo usuário --------------------------------------------------
  let admin = getServiceRoleClient(null, traceId);
  try {
    const usuario = await requireActiveUser(req, ['admin', 'orcamentista']);
    admin = getServiceRoleClient(usuario.id, traceId);
    const provider: 'gemini' | 'anthropic' = body.provider === 'anthropic' ? 'anthropic' : 'gemini';

    let licitacaoId = body.licitacao_id?.trim() ?? null;
    if (!licitacaoId && body.arquivo_id) {
      const { data } = await admin.from('licitacao_arquivos').select('licitacao_id').eq('id', body.arquivo_id.trim()).maybeSingle();
      licitacaoId = data?.licitacao_id ?? null;
    }
    if (!licitacaoId) return errorResponse(400, 'licitacao_id é obrigatório.');

    const { data: licitacao } = await admin.from('licitacoes')
      .select('id, status, criado_por').eq('id', licitacaoId).maybeSingle();
    if (!licitacao) return errorResponse(404, 'Licitação não encontrada.');
    assertPodeEditarLicitacao(usuario, licitacao);
    if (!VALID_START_STATUSES.has(licitacao.status)) {
      return errorResponse(409, `Licitação está em "${licitacao.status}"; a extração só começa em rascunho, aguardando extração ou erro.`);
    }

    const { data: arquivos } = await admin.from('licitacao_arquivos')
      .select('id, mime_type, filename_original, tipo')
      .eq('licitacao_id', licitacaoId)
      .order('created_at', { ascending: true });
    if (!arquivos || arquivos.length === 0) return errorResponse(404, 'Nenhum arquivo nesta licitação.');
    const naoPdf = arquivos.find((a) => a.mime_type !== 'application/pdf');
    if (naoPdf) return errorResponse(415, `"${naoPdf.filename_original}" não é PDF.`);

    // Chave antes de mexer em qualquer estado (falha cedo e sem efeito colateral).
    const apiKey = await lerChave(admin, provider, usuario.id);

    // Contagem de páginas (também valida que o PDF abre).
    const ordenados = [...arquivos].sort((a, b) =>
      (a.tipo === 'planilha_orcamentaria' ? 0 : 1) - (b.tipo === 'planilha_orcamentaria' ? 0 : 1));
    const paginasPorArquivo: Array<{ id: string; ordem: number; paginas: number }> = [];
    for (let i = 0; i < ordenados.length; i++) {
      const doc = await carregarPdf(admin, ordenados[i].id);
      paginasPorArquivo.push({ id: ordenados[i].id, ordem: i + 1, paginas: doc.getPageCount() });
    }

    if (licitacao.status === 'rascunho' || licitacao.status === 'erro') {
      const { error } = await admin.from('licitacoes').update({ status: 'aguardando_extracao' }).eq('id', licitacaoId);
      if (error) return errorResponse(409, `Não foi possível iniciar a extração: ${error.message}`);
    }
    const { error: stErr } = await admin.from('licitacoes').update({ status: 'extraindo' }).eq('id', licitacaoId);
    if (stErr) return errorResponse(409, `Não foi possível iniciar a extração: ${stErr.message}`);

    const { data: extr, error: extrErr } = await admin.from('extracoes_ocr').insert({
      licitacao_id: licitacaoId,
      arquivo_id: ordenados[0].id,
      llm_provider: provider,
      llm_model: provider === 'anthropic' ? CLAUDE_MODEL : GEMINI_MODEL,
      prompt_versao: PROMPT_VERSION,
      status: 'processando',
      heartbeat_em: new Date().toISOString(),
    }).select('id').single();
    if (extrErr || !extr) {
      await admin.from('licitacoes').update({ status: 'erro' }).eq('id', licitacaoId);
      return errorResponse(500, 'Falha ao registrar a extração.', { trace_id: traceId });
    }

    const blocos = paginasPorArquivo.flatMap((a) => {
      const out = [];
      for (let p = 1; p <= a.paginas; p += PAGINAS_POR_BLOCO) {
        out.push({
          extracao_id: extr.id, arquivo_id: a.id, arquivo_ordem: a.ordem,
          pagina_inicio: p, pagina_fim: Math.min(a.paginas, p + PAGINAS_POR_BLOCO - 1), total_paginas: a.paginas,
        });
      }
      return out;
    });
    const { error: blErr } = await admin.from('extracao_blocos').insert(blocos);
    if (blErr) {
      await falhar(admin, extr.id, licitacaoId, new Error(`Falha ao criar blocos: ${blErr.message}`));
      return errorResponse(500, 'Falha ao preparar a extração.', { trace_id: traceId });
    }
    await atualizarProgresso(admin, extr.id);

    const ctx: Contexto = { admin, extracaoId: extr.id, licitacaoId, usuarioId: usuario.id, provider, apiKey, traceId, inicio };
    emSegundoPlano(executar(ctx).catch((e) => falhar(admin, extr.id, licitacaoId!, e)));

    return jsonResponse({
      extracao_id: extr.id,
      licitacao_id: licitacaoId,
      status: 'iniciada',
      blocos: blocos.length,
      paginas: paginasPorArquivo.reduce((s, a) => s + a.paginas, 0),
      message: `Extração iniciada em ${blocos.length} bloco(s) de até ${PAGINAS_POR_BLOCO} páginas. A página atualiza sozinha.`,
      trace_id: traceId,
    }, 202);
  } catch (err) {
    if (err instanceof HttpError) return errorResponse(err.status, err.message, { trace_id: traceId });
    console.error(`[extracao-edital] trace=${traceId}`, err);
    return errorResponse(500, 'Erro interno ao iniciar a extração.', { trace_id: traceId });
  }
});
