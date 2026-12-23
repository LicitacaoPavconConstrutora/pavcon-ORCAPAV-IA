'use server';

import { createClient } from '@/lib/supabase/server';
import { createAdminClient } from '@/lib/supabase/admin';
import { revalidatePath } from 'next/cache';
import { exigirEdicaoLicitacao, exigirPapel } from '@/lib/auth';
import {
  calcularPropostaItens,
  celulaCsv,
  type ItemCalculo,
  type ItemResultado,
  type ResultadoCalculo,
} from '@/lib/calculo-proposta';
import { normalizeClasse, normalizeFonte as normalizarFonte } from '@/lib/fonte';

// Autorização: perfil ativo e editor da licitação (dono ou admin). As
// Server Actions usam o service-role, então a checagem tem que ser aqui.
async function negarEdicao(licitacaoId: string): Promise<string | null> {
  try {
    await exigirEdicaoLicitacao(licitacaoId);
    return null;
  } catch (e) {
    return e instanceof Error ? e.message : 'Sem permissão.';
  }
}

interface ActionResult {
  ok?: boolean;
  error?: string;
  details?: unknown;
}

/**
 * Otimiza os PDFs da licitação antes da extração:
 *   - Recompressão lossless via pdf-lib (object streams)
 *   - Strip de metadata desnecessária
 *
 * Reduz 15-30% o tamanho típico, acelera upload pro Gemini e economiza
 * tokens de imagem. NÃO altera conteúdo visual.
 *
 * Retorna stats por arquivo + redução total.
 */
export async function otimizarPdfs(
  licitacaoId: string,
): Promise<ActionResult & {
  otimizados?: Array<{
    filename: string;
    antes_bytes: number;
    depois_bytes: number;
    reducao_pct: number;
    skipped?: boolean;
    motivo_skip?: string;
  }>;
  total_antes_bytes?: number;
  total_depois_bytes?: number;
  total_reducao_pct?: number;
}> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/pdf-otimizar`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ licitacao_id: licitacaoId }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch {}

  revalidatePath(`/licitacoes/${licitacaoId}`);

  if (!res.ok) {
    return { error: `Otimização falhou (${res.status}): ${(body.error as string) ?? text.slice(0, 200)}` };
  }
  return {
    ok: true,
    otimizados: body.otimizados as Array<{
      filename: string;
      antes_bytes: number;
      depois_bytes: number;
      reducao_pct: number;
      skipped?: boolean;
      motivo_skip?: string;
    }> | undefined,
    total_antes_bytes: body.total_antes_bytes as number | undefined,
    total_depois_bytes: body.total_depois_bytes as number | undefined,
    total_reducao_pct: body.total_reducao_pct as number | undefined,
  };
}

/**
 * Classifica cada página dos PDFs via Gemini Flash. Retorna preview de quais
 * são relevantes vs descartáveis — NÃO modifica nada.
 */
export async function classificarPaginasPdf(
  licitacaoId: string,
): Promise<ActionResult & {
  arquivos?: Array<{
    arquivo_id: string;
    filename: string;
    total_paginas: number;
    paginas_relevantes: number[];
    paginas_descartaveis: number[];
    reducao_estimada_pct: number;
    paginas?: Array<{ num: number; classe: string; confianca: number; justificativa: string }>;
    erro?: string;
  }>;
  total_paginas?: number;
  total_paginas_descartaveis?: number;
  total_reducao_estimada_pct?: number;
}> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/pdf-classificar-paginas`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ licitacao_id: licitacaoId }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch {}
  if (!res.ok) return { error: `Classificação falhou (${res.status}): ${(body.error as string) ?? text.slice(0, 200)}` };
  return {
    ok: true,
    arquivos: body.arquivos as Array<{
      arquivo_id: string;
      filename: string;
      total_paginas: number;
      paginas_relevantes: number[];
      paginas_descartaveis: number[];
      reducao_estimada_pct: number;
      paginas?: Array<{ num: number; classe: string; confianca: number; justificativa: string }>;
      erro?: string;
    }> | undefined,
    total_paginas: body.total_paginas as number | undefined,
    total_paginas_descartaveis: body.total_paginas_descartaveis as number | undefined,
    total_reducao_estimada_pct: body.total_reducao_estimada_pct as number | undefined,
  };
}

/**
 * Aplica o corte: substitui cada PDF no Storage por uma versão só com as
 * páginas indicadas. Destrutivo — não tem rollback automático.
 */
export async function cortarPaginasPdf(
  licitacaoId: string,
  cortes: Array<{ arquivo_id: string; paginas_manter: number[] }>,
): Promise<ActionResult & {
  resultados?: Array<{
    arquivo_id: string;
    filename?: string;
    antes_bytes?: number;
    depois_bytes?: number;
    paginas_antes?: number;
    paginas_depois?: number;
    reducao_pct?: number;
    erro?: string;
  }>;
  total_reducao_pct?: number;
}> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/pdf-cortar-paginas`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ licitacao_id: licitacaoId, cortes }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch {}

  revalidatePath(`/licitacoes/${licitacaoId}`);

  if (!res.ok) return { error: `Corte falhou (${res.status}): ${(body.error as string) ?? text.slice(0, 200)}` };
  return {
    ok: true,
    resultados: body.resultados as Array<{
      arquivo_id: string;
      filename?: string;
      antes_bytes?: number;
      depois_bytes?: number;
      paginas_antes?: number;
      paginas_depois?: number;
      reducao_pct?: number;
      erro?: string;
    }> | undefined,
    total_reducao_pct: body.total_reducao_pct as number | undefined,
  };
}

export async function startExtraction(
  licitacaoId: string,
  _arquivoId: string | null,
  provider: 'gemini' | 'anthropic' = 'gemini',
): Promise<ActionResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const {
    data: { session },
  } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/extracao-edital`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    // Manda licitacao_id pra função processar TODOS os arquivos da licitação.
    // provider escolhe o LLM (gemini default; anthropic = Claude Sonnet 4.5).
    body: JSON.stringify({ licitacao_id: licitacaoId, provider }),
  });
  const text = await res.text();
  let body: unknown;
  try {
    body = JSON.parse(text);
  } catch {
    body = text;
  }

  revalidatePath(`/licitacoes/${licitacaoId}`);

  if (!res.ok) {
    return { error: `Extração falhou (${res.status})`, details: body };
  }
  return { ok: true };
}

export async function saveExtractionEdits(
  licitacaoId: string,
  extracaoId: string,
  jsonCorrigido: { cabecalho: Record<string, unknown>; itens: ExtractedItem[] },
): Promise<ActionResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Não autenticado.' };

  // Server-side: usa admin (service_role) pra contornar RLS nas tabelas
  // composicoes_extraidas e composicao_propria_itens, que são populadas
  // por Edge Functions. A autorização já foi validada (user autenticado
  // + dono da revisão; checagem extra abaixo via licitacao_id).
  const admin = createAdminClient();

  const { data: extr } = await admin
    .from('extracoes_ocr')
    .select('id')
    .eq('id', extracaoId)
    .eq('licitacao_id', licitacaoId)
    .maybeSingle();
  if (!extr) return { error: 'Extração não pertence a esta licitação.' };

  // 1) Itens e subitens numa transação só (gravar_itens_orcamento): ou grava
  //    tudo ou nada. Antes eram três passos soltos (apaga, reinsere, insere
  //    subitens) e uma falha no meio deixava o orçamento pela metade.
  const montagem = montarItensGravacao(jsonCorrigido.itens as unknown as ItemEntrada[]);
  const { error: gravErr } = await admin.rpc('gravar_itens_orcamento', {
    p_licitacao_id: licitacaoId,
    p_extracao_id: extracaoId,
    p_itens: montagem.itens,
  });
  if (gravErr) return { error: `Falha ao gravar itens: ${gravErr.message}` };

  // 2) Só depois marca a revisão (json_corrigido + quem revisou).
  const { error: extrErr } = await admin
    .from('extracoes_ocr')
    .update({
      json_corrigido: jsonCorrigido,
      status: 'revisada_humano',
      revisado_por: user.id,
      revisado_em: new Date().toISOString(),
    })
    .eq('id', extracaoId)
    .eq('licitacao_id', licitacaoId);
  if (extrErr) return { error: `Itens gravados, mas falhou ao marcar a revisão: ${extrErr.message}` };

  revalidatePath(`/licitacoes/${licitacaoId}`);
  return { ok: true };
}

export async function approveExtraction(
  licitacaoId: string,
): Promise<ActionResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  // Transição: aguardando_revisao_humana → criando_composicoes_edital
  // (é o próximo estado válido segundo a state machine)
  const { error } = await supabase
    .from('licitacoes')
    .update({ status: 'criando_composicoes_edital' })
    .eq('id', licitacaoId)
    .eq('status', 'aguardando_revisao_humana');
  if (error) return { error: error.message };

  revalidatePath(`/licitacoes/${licitacaoId}`);
  return { ok: true };
}

interface ImportarManualResult extends ActionResult {
  composicoes_inseridas?: number;
  sub_itens_inseridos?: number;
  /** True quando o JSON do LLM veio truncado e foi reparado automaticamente.
   * O orçamentista deve conferir se faltou item no fim do orçamento. */
  json_reparado?: boolean;
}

const SOURCE_LABELS: Record<string, { provider: 'gemini' | 'anthropic' | 'openai' | 'voyage' | 'orcafascio'; model: string }> = {
  notebooklm: { provider: 'gemini', model: 'gemini-2.5-pro (via NotebookLM — manual)' },
  claude_code: { provider: 'anthropic', model: 'claude (via Claude Code — manual)' },
  outro: { provider: 'gemini', model: 'desconhecido (manual)' },
};

interface ManualItem {
  item_codigo: string;
  nivel: number;
  pai: string | null;
  tipo: 'grupo' | 'servico';
  codigo: string | null;
  fonte: string | null;
  descricao: string;
  unidade: string | null;
  quantidade: number | null;
  preco_unitario_sem_bdi: number | null;
  preco_unitario_com_bdi: number | null;
  preco_total: number | null;
  composicao_propria?: {
    itens: Array<{
      classe: string;
      codigo: string | null;
      fonte: string;
      descricao: string;
      unidade: string | null;
      coeficiente: number;
      preco_unitario: number | null;
    }>;
  };
}

interface ManualJson {
  cabecalho: Record<string, unknown>;
  itens: ManualItem[];
}

function validateManualJson(raw: unknown): ManualJson {
  if (!raw || typeof raw !== 'object') throw new Error('JSON deve ser um objeto.');
  const o = raw as Record<string, unknown>;
  if (!o.cabecalho || typeof o.cabecalho !== 'object') {
    throw new Error('Faltou "cabecalho" no JSON.');
  }
  if (!Array.isArray(o.itens)) {
    throw new Error('"itens" deve ser um array.');
  }
  for (let i = 0; i < o.itens.length; i++) {
    const it = o.itens[i] as Partial<ManualItem>;
    if (!it.item_codigo) throw new Error(`Item #${i}: faltou item_codigo.`);
    if (typeof it.nivel !== 'number') throw new Error(`Item ${it.item_codigo}: nivel deve ser número.`);
    if (it.tipo !== 'grupo' && it.tipo !== 'servico') {
      throw new Error(`Item ${it.item_codigo}: tipo deve ser "grupo" ou "servico".`);
    }
    if (!it.descricao) throw new Error(`Item ${it.item_codigo}: faltou descricao.`);
  }
  return o as unknown as ManualJson;
}

function stripCodeFences(s: string): string {
  // Aceita bloco sem a cerca de fechamento (resposta de LLM cortada).
  const t = s.trim();
  const ini = t.indexOf('```');
  if (ini < 0) return t;
  const m = t.slice(ini).match(/^```(?:json)?\s*([\s\S]*?)(?:```|$)/);
  return m ? m[1].trim() : t;
}

/**
 * Detecta items que foram marcados como SINAPI/ORSE/etc mas com código
 * sinalizando que são ADAPTAÇÕES do edital (variação local da composição
 * oficial). Reclassifica como PROPRIA pra que o cadastrar-edital crie
 * uma composição própria no MyBase em vez de tentar resolver o code
 * inexistente no banco público (que zera o preço).
 *
 * Padrões detectados (case-insensitive):
 *   - Sufixos: "-A", "-ADAP", "-ADAPT", "-ADAPTADA", "-ADAPTADO",
 *     " - ADAP", "ADAP " no meio
 *   - Texto literal "COMPOSIÇÃO XX" / "COMPOSICAO XX" como código
 *
 * Retorna { fonte, codigo_original } com fonte_original preservado em
 * metadata pra rastreabilidade.
 */
function detectarCodigoAdaptado(
  fonte: string | null,
  codigo: string | null,
): { reclassificarComoPropria: boolean; motivo?: string } {
  if (!codigo || !fonte) return { reclassificarComoPropria: false };
  const f = fonte.toUpperCase();
  if (f === 'PROPRIA' || f === 'OUTRA') return { reclassificarComoPropria: false };

  const c = codigo.toUpperCase().trim();

  // Texto literal "COMPOSIÇÃO 07" ou "COMPOSICAO 07" como código
  if (/^COMPOSI[CÇ][ÃA]O\s*[\d_-]+/i.test(c)) {
    return {
      reclassificarComoPropria: true,
      motivo: `código "${codigo}" é texto literal (não é código ${fonte}) — provável composição própria do edital`,
    };
  }

  // Sufixos de adaptação: -ADAP, -ADAPT, -ADAPTADA, -A no final
  if (/[\s-]ADAPT?(?:AD[OA])?\s*$|^ADAPTAD[OA]\s|\sADAP\s|\s-\s*A\s*$|-A$|-ADAP$/i.test(c)) {
    return {
      reclassificarComoPropria: true,
      motivo: `código "${codigo}" tem sufixo de adaptação — composição ${fonte} foi modificada pelo órgão`,
    };
  }

  return { reclassificarComoPropria: false };
}

/**
 * Tenta reparar JSON truncado (típico em respostas de LLM cortadas no meio).
 * Estratégia: localiza o último `}` válido dentro do array `itens` e trunca
 * tudo depois disso, fechando o array e o objeto raiz manualmente.
 *
 * Retorna { parsed, recuperados, descartados } ou null se nem isso funcionar.
 */
function tryParseTruncatedJSON(raw: string): {
  parsed: unknown;
  recuperados: number;
  descartados: 'parcial' | null;
} | null {
  // Localiza início do array itens
  const itensStart = raw.search(/"itens"\s*:\s*\[/);
  if (itensStart < 0) return null;
  const arrayOpen = raw.indexOf('[', itensStart);
  if (arrayOpen < 0) return null;

  // Caminha pelo array contando objetos top-level. Quando encontrar EOF
  // ou char inválido, trunca depois do último `}` que fechou um objeto
  // top-level (depth voltou a 0) e fecha o array + objeto raiz.
  let depth = 0;
  let inString = false;
  let escape = false;
  let lastValidObjectEnd = -1; // posição depois do último `}` top-level válido

  for (let i = arrayOpen + 1; i < raw.length; i++) {
    const c = raw[i];
    if (escape) { escape = false; continue; }
    if (c === '\\') { escape = true; continue; }
    if (c === '"') { inString = !inString; continue; }
    if (inString) continue;
    if (c === '{') depth++;
    else if (c === '}') {
      depth--;
      if (depth === 0) lastValidObjectEnd = i + 1;
    } else if (c === ']' && depth === 0) {
      // Array fechou normalmente — JSON é válido, não precisa reparar
      return null;
    }
  }

  if (lastValidObjectEnd < 0) return null;

  // Constrói JSON reparado: tudo até o último objeto + `]` + `}`
  const reparado = raw.slice(0, lastValidObjectEnd) + ']}';
  try {
    const parsed = JSON.parse(reparado);
    const itens = (parsed as { itens?: unknown[] }).itens ?? [];
    return {
      parsed,
      recuperados: itens.length,
      descartados: 'parcial',
    };
  } catch {
    return null;
  }
}

// Valores aceitos pelo enum `fonte_referencia` no Postgres. Manter
// sincronizado com a migration de bases (SQL ALTER TYPE ADD VALUE).
// Mesmas regras da Edge Function (lib/fonte.ts é cópia de
// supabase/functions/_shared/fonte.ts; o teste garante que não divergem).
function normalizeFonte(raw: string | null | undefined): string | null {
  return normalizarFonte(raw).fonte;
}

interface SubitemEntrada {
  classe?: string | null;
  codigo?: string | null;
  fonte?: string | null;
  descricao?: string | null;
  unidade?: string | null;
  coeficiente?: number | string | null;
  preco_unitario?: number | string | null;
}

interface ItemEntrada {
  item_codigo: string;
  nivel: number;
  pai: string | null;
  tipo: 'grupo' | 'servico';
  codigo: string | null;
  fonte: string | null;
  descricao: string;
  unidade: string | null;
  quantidade: number | null;
  preco_unitario_sem_bdi: number | null;
  preco_unitario_com_bdi: number | null;
  preco_total: number | null;
  composicao_propria?: { itens?: SubitemEntrada[] } | null;
}

/**
 * Converte itens (revisão manual ou JSON importado) no formato do RPC
 * gravar_itens_orcamento, que grava tudo numa transação. Regras:
 * - fonte normalizada pelo enum; desconhecida vira OUTRA com o original na metadata;
 * - código adaptado (sufixo -A, "COMPOSIÇÃO 07"...) vira PROPRIA;
 * - subitens seguem qualquer item cuja fonte FINAL seja PROPRIA (antes só
 *   passavam se o texto fosse exatamente "PROPRIA" e se perdiam em
 *   "Própria", "CPU" ou itens reclassificados);
 * - item_codigo repetido recebe sufixo #N.
 */
function montarItensGravacao(itens: ItemEntrada[]) {
  const vistos = new Map<string, number>();
  let reclassificadas = 0;
  let subitensDescartados = 0;
  const out = itens.map((item) => {
    const fonteNormalizada = normalizeFonte(item.fonte);
    const adapt = detectarCodigoAdaptado(fonteNormalizada, item.codigo);
    const fonteFinal = adapt.reclassificarComoPropria ? 'PROPRIA' : fonteNormalizada;
    if (adapt.reclassificarComoPropria) reclassificadas++;

    const n = (vistos.get(item.item_codigo) ?? 0) + 1;
    vistos.set(item.item_codigo, n);

    const metadata: Record<string, unknown> = {};
    if (item.fonte && fonteNormalizada === 'OUTRA' && item.fonte.toUpperCase() !== 'OUTRA') {
      metadata.fonte_original = item.fonte;
    }
    if (adapt.reclassificarComoPropria) {
      metadata.fonte_original = item.fonte ?? null;
      metadata.codigo_original = item.codigo ?? null;
      metadata.reclassificada_motivo = adapt.motivo;
    }
    if (n > 1) metadata.item_codigo_original = item.item_codigo;

    const subitens: Array<Record<string, unknown>> = [];
    if (fonteFinal === 'PROPRIA') {
      for (const sub of item.composicao_propria?.itens ?? []) {
        const coef = sub.coeficiente == null || sub.coeficiente === '' ? NaN : Number(sub.coeficiente);
        const descricao = String(sub.descricao ?? '').trim();
        if (!Number.isFinite(coef) || !descricao) {
          subitensDescartados++;
          continue;
        }
        const pu = sub.preco_unitario == null || sub.preco_unitario === '' ? null : Number(sub.preco_unitario);
        subitens.push({
          classe: normalizeClasse(sub.classe),
          codigo: sub.codigo ? String(sub.codigo) : null,
          fonte: normalizeFonte(sub.fonte) ?? 'OUTRA',
          descricao,
          unidade: sub.unidade ? String(sub.unidade) : null,
          coeficiente: coef,
          preco_unitario: pu != null && Number.isFinite(pu) ? pu : null,
        });
      }
    }

    return {
      item_codigo: n > 1 ? `${item.item_codigo}#${n}` : item.item_codigo,
      item_nivel: item.nivel,
      item_pai_codigo: item.pai,
      tipo_linha: item.tipo,
      codigo: item.codigo,
      fonte: fonteFinal,
      descricao: item.descricao,
      unidade: item.unidade,
      quantidade: item.quantidade,
      preco_unitario_sem_bdi: item.preco_unitario_sem_bdi,
      preco_unitario_com_bdi: item.preco_unitario_com_bdi,
      preco_total: item.preco_total,
      metadata,
      subitens,
    };
  });
  return {
    itens: out,
    reclassificadas,
    subitensDescartados,
    totalSubitens: out.reduce((s, i) => s + i.subitens.length, 0),
  };
}

export async function importarExtracaoManual(
  licitacaoId: string,
  jsonText: string,
  source: 'notebooklm' | 'claude_code' | 'outro',
): Promise<ImportarManualResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const t0 = Date.now();
  try {
  console.log('[importar] start', { licitacaoId, source, jsonLen: jsonText.length });
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  console.log('[importar] auth', { ms: Date.now() - t0, userId: user?.id });
  if (!user) return { error: 'Não autenticado.' };

  // Parse + validate (com recuperação resiliente pra JSON truncado pelo LLM)
  let parsed: ManualJson;
  let jsonReparado = false;
  try {
    const cleaned = stripCodeFences(jsonText);
    try {
      parsed = validateManualJson(JSON.parse(cleaned));
      console.log('[importar] parsed', { ms: Date.now() - t0, itens: parsed.itens.length });
    } catch (parseErr) {
      // Tenta reparar JSON truncado (LLM cortou a resposta no meio).
      // Recupera o que dá, mantém warning explícito no retorno.
      const recovery = tryParseTruncatedJSON(cleaned);
      if (recovery) {
        parsed = validateManualJson(recovery.parsed);
        jsonReparado = true;
        console.warn('[importar] JSON reparado', {
          ms: Date.now() - t0,
          itens: parsed.itens.length,
          erro_original: parseErr instanceof Error ? parseErr.message : String(parseErr),
        });
      } else {
        return {
          error: `JSON inválido e irrecuperável: ${parseErr instanceof Error ? parseErr.message : String(parseErr)}. Provavelmente o LLM (NotebookLM/Claude) cortou a resposta no meio — peça pra ele continuar de onde parou ou rode a extração novamente.`,
        };
      }
    }
  } catch (e) {
    return { error: `JSON inválido: ${e instanceof Error ? e.message : String(e)}` };
  }

  const admin = createAdminClient();

  // Verifica licitação
  const { data: licitacao, error: licErr } = await admin
    .from('licitacoes')
    .select('id, status')
    .eq('id', licitacaoId)
    .maybeSingle();
  if (licErr || !licitacao) return { error: 'Licitação não encontrada.' };
  const ALLOWED = new Set(['rascunho', 'aguardando_extracao', 'aguardando_revisao_humana', 'erro']);
  if (!ALLOWED.has(licitacao.status)) {
    return { error: `Licitação está em "${licitacao.status}", precisa estar em rascunho/aguardando_extracao/aguardando_revisao_humana/erro.` };
  }

  // Pega o primeiro arquivo da licitação pra referenciar na extração
  const { data: arquivos } = await admin
    .from('licitacao_arquivos')
    .select('id')
    .eq('licitacao_id', licitacaoId)
    .order('created_at')
    .limit(1);
  const arquivoId = arquivos?.[0]?.id;
  if (!arquivoId) {
    return { error: 'Suba pelo menos um arquivo antes de importar o JSON.' };
  }

  // Extrações anteriores ficam no histórico (antes eram apagadas). Os itens
  // da licitação são substituídos de uma vez pelo RPC transacional abaixo.

  // Atualiza campos do cabeçalho na licitação (BDI, bases, municipio, etc.).
  // Faltava: sem isso, orcafascio-cadastrar-edital builda grupos sem municipio
  // (gera nome ambíguo e conflita em retries), e cadastrar-orcamento perde o
  // BDI default. Roda BEFORE de criar a extracao_ocr porque o save dos itens
  // depende da licitação estar consistente.
  const cabecalho = (parsed.cabecalho ?? {}) as Record<string, unknown>;
  const bases = Array.isArray(cabecalho.bases_utilizadas)
    ? (cabecalho.bases_utilizadas as string[])
        .map((b) => normalizeFonte(b))
        .filter((b): b is string => b != null && b !== 'PROPRIA')
        // Remove duplicatas (SICRO + SICRO3 viram dois entries)
        .filter((b, i, arr) => arr.indexOf(b) === i)
    : null;
  const ufRaw = cabecalho.uf;
  const uf = typeof ufRaw === 'string' ? ufRaw.toUpperCase().slice(0, 2) : null;
  const bdiNum = cabecalho.bdi_percentual != null
    ? Number(cabecalho.bdi_percentual)
    : null;
  const leisNum = cabecalho.leis_sociais_percentual != null
    ? Number(cabecalho.leis_sociais_percentual)
    : null;
  await admin
    .from('licitacoes')
    .update({
      municipio: cabecalho.municipio ?? null,
      uf,
      orgao_licitante: cabecalho.orgao ?? null,
      ...(bdiNum != null && Number.isFinite(bdiNum) ? { bdi_referencia_edital: bdiNum } : {}),
      ...(leisNum != null && Number.isFinite(leisNum) ? { leis_sociais_referencia: leisNum } : {}),
      ...(bases && bases.length > 0 ? { bases_referencia: bases } : {}),
    })
    .eq('id', licitacaoId);

  // Cria extração
  const meta = SOURCE_LABELS[source] ?? SOURCE_LABELS.outro;
  const { data: extr, error: extrErr } = await admin
    .from('extracoes_ocr')
    .insert({
      licitacao_id: licitacaoId,
      arquivo_id: arquivoId,
      llm_provider: meta.provider,
      llm_model: meta.model,
      prompt_versao: 'pavcon-extracao-manual',
      status: 'sucesso',
      json_extraido: parsed,
      tokens_input: 0,
      tokens_output: 0,
      custo_usd: 0,
      duracao_ms: 0,
      concluido_em: new Date().toISOString(),
    })
    .select('id')
    .single();
  if (extrErr || !extr) {
    console.error('[importar] extracao_ocr insert FAILED', extrErr);
    return { error: `Falha ao criar extracao_ocr: ${extrErr?.message}` };
  }
  const extracaoId = extr.id as string;
  console.log('[importar] extracao_ocr created', { ms: Date.now() - t0, extracaoId });

  // Itens + subitens das composições próprias numa transação só.
  const montagem = montarItensGravacao(parsed.itens as unknown as ItemEntrada[]);
  const { data: gravado, error: gravErr } = await admin.rpc('gravar_itens_orcamento', {
    p_licitacao_id: licitacaoId,
    p_extracao_id: extracaoId,
    p_itens: montagem.itens,
  });
  if (gravErr) {
    console.error('[importar] gravar_itens_orcamento FAILED', gravErr);
    await admin
      .from('extracoes_ocr')
      .update({ status: 'falha', erro_detalhe: `Falha ao gravar itens: ${gravErr.message}`.slice(0, 2000) })
      .eq('id', extracaoId);
    return { error: `Falha ao gravar os itens: ${gravErr.message}` };
  }
  const compRows = montagem.itens;
  const subRows = { length: montagem.totalSubitens };
  console.log('[importar] itens gravados', {
    ms: Date.now() - t0,
    gravado,
    reclassificadas: montagem.reclassificadas,
    subitens_descartados: montagem.subitensDescartados,
  });

  // Transições: rascunho/aguardando_extracao → extraindo → extracao_concluida → aguardando_revisao_humana
  if (licitacao.status === 'rascunho') {
    await admin.from('licitacoes').update({ status: 'aguardando_extracao' }).eq('id', licitacaoId);
  }
  if (['rascunho', 'aguardando_extracao'].includes(licitacao.status)) {
    await admin.from('licitacoes').update({ status: 'extraindo' }).eq('id', licitacaoId);
    await admin.from('licitacoes').update({ status: 'extracao_concluida' }).eq('id', licitacaoId);
  }
  await admin
    .from('licitacoes')
    .update({ status: 'aguardando_revisao_humana' })
    .eq('id', licitacaoId);
  console.log('[importar] status final', { ms: Date.now() - t0 });

  revalidatePath(`/licitacoes/${licitacaoId}`);
  console.log('[importar] done', {
    ms: Date.now() - t0,
    comps: compRows.length,
    subs: subRows.length,
  });

  return {
    ok: true,
    composicoes_inseridas: compRows.length,
    sub_itens_inseridos: subRows.length,
    json_reparado: jsonReparado,
  };
  } catch (e) {
    console.error('[importar] uncaught', { ms: Date.now() - t0, err: e });
    return { error: `Erro interno: ${e instanceof Error ? e.message : String(e)}` };
  }
}

export async function cadastrarNoOrcafascio(
  licitacaoId: string,
): Promise<ActionResult & {
  grupo_descricao?: string;
  composicoes_criadas?: number;
  composicoes_puladas?: number;
  itens_adicionados?: number;
  warnings?: string[];
}> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  // Pega a credencial Orçafascio ativa (auth_type='api')
  const { data: creds, error: credErr } = await supabase
    .from('api_credentials')
    .select('id, metadata')
    .eq('provider', 'orcafascio')
    .eq('ativo', true);
  if (credErr) return { error: `Falha ao listar credenciais: ${credErr.message}` };
  const cred = (creds ?? []).find(
    (c) => (c.metadata as { auth_type?: string } | null)?.auth_type === 'api',
  );
  if (!cred) {
    return {
      error: 'Nenhuma credencial Orçafascio com auth_type="api" cadastrada. Cadastre uma no Vault primeiro.',
    };
  }

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/orcafascio-cadastrar-edital`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      licitacao_id: licitacaoId,
      credential_id: cred.id,
    }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch {}

  revalidatePath(`/licitacoes/${licitacaoId}`);

  if (!res.ok) {
    return {
      error: `Cadastro falhou (${res.status}): ${(body.error as string) ?? text.slice(0, 200)}`,
      details: body.details ?? null,
    };
  }

  return {
    ok: true,
    grupo_descricao: body.grupo_descricao as string | undefined,
    composicoes_criadas: body.composicoes_criadas as number | undefined,
    composicoes_puladas: body.composicoes_puladas as number | undefined,
    itens_adicionados: body.itens_adicionados as number | undefined,
    warnings: body.warnings as string[] | undefined,
  };
}

export async function cadastrarOrcamentoCompleto(
  licitacaoId: string,
): Promise<ActionResult & {
  budget_id?: string;
  budget_url?: string;
  etapas_criadas?: number;
  composicoes_criadas?: number;
  total_itens_batch?: number;
  bdi?: number;
  leis_sociais_horista?: number;
  bancos_configurados?: string[];
  warnings?: string[];
  mybase?: {
    composicoes_criadas: number;
    itens_adicionados: number;
    warnings?: string[];
  };
}> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  // PASSO 1 IMPLÍCITO: se existem PROPRIA sem orcafascio_composition_id,
  // roda o cadastro no MyBase primeiro. Sem isso, as PROPRIA vão pro
  // orçamento com valor R$ 0,00. Usuário avançado pode pular usando o
  // botão azul direto, mas o caminho normal é fazer tudo em uma jogada.
  const { data: pendentes } = await supabase
    .from('composicoes_extraidas')
    .select('id')
    .eq('licitacao_id', licitacaoId)
    .eq('fonte', 'PROPRIA')
    .eq('tipo_linha', 'servico')
    .is('orcafascio_composition_id', null);

  let mybaseResult: {
    composicoes_criadas: number;
    itens_adicionados: number;
    warnings?: string[];
  } | undefined;

  if (pendentes && pendentes.length > 0) {
    // Garante status compatível com cadastrar-edital (criando_composicoes_edital).
    // Se status estiver em aguardando_revisao_humana, transiciona.
    const { data: licStatus } = await supabase
      .from('licitacoes')
      .select('status')
      .eq('id', licitacaoId)
      .maybeSingle();
    if (licStatus?.status === 'aguardando_revisao_humana') {
      await supabase
        .from('licitacoes')
        .update({ status: 'criando_composicoes_edital' })
        .eq('id', licitacaoId);
    }

    const mybase = await cadastrarNoOrcafascio(licitacaoId);
    if (mybase?.error) {
      return { error: `Falha no Passo 1 (MyBase): ${mybase.error}` };
    }
    mybaseResult = {
      composicoes_criadas: mybase.composicoes_criadas ?? 0,
      itens_adicionados: mybase.itens_adicionados ?? 0,
      warnings: mybase.warnings,
    };
  }

  // Busca a credencial WEB (auth_type='web') — diferente da API (auth_type='api')
  const { data: creds, error: credErr } = await supabase
    .from('api_credentials')
    .select('id, metadata')
    .eq('provider', 'orcafascio')
    .eq('ativo', true);
  if (credErr) return { error: `Falha ao listar credenciais: ${credErr.message}` };
  const cred = (creds ?? []).find(
    (c) => (c.metadata as { auth_type?: string } | null)?.auth_type === 'web',
  );
  if (!cred) {
    return {
      error: 'Nenhuma credencial Orçafascio com auth_type="web" cadastrada. Cadastre a senha do Orçafascio no Vault primeiro.',
    };
  }

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/orcafascio-cadastrar-orcamento`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({ licitacao_id: licitacaoId, credential_id: cred.id }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch {}

  revalidatePath(`/licitacoes/${licitacaoId}`);

  if (!res.ok) {
    return {
      error: `Cadastro do orçamento falhou (${res.status}): ${(body.error as string) ?? text.slice(0, 300)}`,
      details: body.details ?? null,
    };
  }

  return {
    ok: true,
    budget_id: body.budget_id as string | undefined,
    budget_url: body.budget_url as string | undefined,
    etapas_criadas: body.etapas_criadas as number | undefined,
    composicoes_criadas: body.composicoes_criadas as number | undefined,
    total_itens_batch: body.total_itens_batch as number | undefined,
    bdi: body.bdi as number | undefined,
    leis_sociais_horista: body.leis_sociais_horista as number | undefined,
    bancos_configurados: body.bancos_configurados as string[] | undefined,
    warnings: body.warnings as string[] | undefined,
    mybase: mybaseResult,
  };
}

// =============================================================================
// Proposta Readequada — desconto linear seletivo (regras de licitação)
// =============================================================================
// Regras aplicadas:
//   1. BDI da proposta = BDI do edital (NÃO se aplica desconto sobre o BDI).
//   2. Desconto X% NÃO incide sobre custos de mão de obra (insumos com
//      classe='MAO_DE_OBRA'). Só incide sobre materiais, equipamentos, etc.
//
// Math (por item):
//   custo_total_sem_BDI = pu_unitario_sem_BDI × quantidade
//   custo_MO  = Σ (coef × pu) dos insumos com classe=MAO_DE_OBRA × quantidade
//   custo_outros = custo_total_sem_BDI − custo_MO
//   desconto_R$ = custo_outros × (desconto%/100)
//   pu_proposta_sem_BDI = (custo_total_sem_BDI − desconto_R$) / quantidade
//   pu_proposta_com_BDI = pu_proposta_sem_BDI × (1 + BDI/100)
//
// Precisão da decomposição MO:
//   - PROPRIA: exato (temos os sub-itens com classe no nosso banco)
//   - SINAPI/SICRO/etc: estimado por banco via tabela hardcoded (próx iter:
//     buscar do Orçafascio). % conservador defensável em primeira aproximação.

// Fórmula e arredondamento: ver src/lib/calculo-proposta.ts (cópia idêntica de
// supabase/functions/_shared/calculo-proposta.ts, a mesma usada pela Edge
// Function que cadastra a proposta). Este arquivo NÃO calcula nada por conta
// própria: o valor mostrado aqui é o mesmo que o servidor vai aplicar.

export interface PropostaResult extends Partial<ResultadoCalculo> {
  ok?: boolean;
  error?: string;
  bdi_edital: number | null;
  desconto_solicitado_pct: number;
  total_edital_com_bdi: number;
  total_proposta_com_bdi: number;
  economia: number;
  desconto_efetivo_global_pct: number;
  custo_mo_preservado: number;
  custo_outros_descontavel: number;
  itens: ItemResultado[];
  alertas: string[];
  requer_aceite_mo_estimada?: boolean;
  itens_mo_estimada?: number;
}

async function carregarItensProposta(licitacaoId: string): Promise<
  { error: string } | { bdi: number; itens: ItemCalculo[] }
> {
  const admin = createAdminClient();
  const { data: lic } = await admin
    .from('licitacoes')
    .select('id, bdi_referencia_edital')
    .eq('id', licitacaoId)
    .maybeSingle();
  if (!lic) return { error: 'Licitação não encontrada.' };

  let bdi: number | null = lic.bdi_referencia_edital != null ? Number(lic.bdi_referencia_edital) : null;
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
    return { error: 'BDI do edital não informado. Preencha o BDI na revisão da extração.' };
  }

  const { data: comps } = await admin
    .from('composicoes_extraidas')
    .select('id, item_codigo, descricao, fonte, codigo, quantidade, unidade, preco_unitario_sem_bdi, preco_unitario_com_bdi, ordem')
    .eq('licitacao_id', licitacaoId)
    .eq('tipo_linha', 'servico')
    .order('ordem', { ascending: true });
  if (!comps || comps.length === 0) return { error: 'Nenhuma composição extraída.' };

  const propriaIds = comps
    .filter((c) => String(c.fonte ?? '').toUpperCase() === 'PROPRIA')
    .map((c) => c.id as string);
  const subs = new Map<string, NonNullable<ItemCalculo['subitens']>>();
  if (propriaIds.length > 0) {
    const { data } = await admin
      .from('composicao_propria_itens')
      .select('composicao_extraida_id, classe, unidade, descricao, coeficiente, preco_unitario')
      .in('composicao_extraida_id', propriaIds);
    for (const s of data ?? []) {
      const k = s.composicao_extraida_id as string;
      if (!subs.has(k)) subs.set(k, []);
      subs.get(k)!.push(s);
    }
  }

  return {
    bdi,
    itens: comps.map((c) => ({
      id: c.id,
      item_codigo: c.item_codigo,
      descricao: c.descricao,
      fonte: c.fonte,
      codigo: c.codigo,
      unidade: c.unidade,
      quantidade: c.quantidade,
      pu_sem_bdi: c.preco_unitario_sem_bdi,
      pu_com_bdi: c.preco_unitario_com_bdi,
      subitens: subs.get(c.id as string) ?? [],
    })),
  };
}

// Simula a proposta. Não grava nada: o valor só é gravado quando a proposta
// é cadastrada e verificada no Orçafascio (Edge Function), e só vira oficial
// na aprovação.
export async function calcularProposta(
  licitacaoId: string,
  descontoPercentual: number,
  /** Edital exige desconto linear: desconta a mão de obra também (Ajuste RDC). */
  descontoLinear = false,
): Promise<PropostaResult> {
  const empty: PropostaResult = {
    bdi_edital: null,
    desconto_solicitado_pct: descontoPercentual,
    total_edital_com_bdi: 0,
    total_proposta_com_bdi: 0,
    economia: 0,
    desconto_efetivo_global_pct: 0,
    custo_mo_preservado: 0,
    custo_outros_descontavel: 0,
    itens: [],
    alertas: [],
  };
  if (!Number.isFinite(descontoPercentual) || descontoPercentual <= 0 || descontoPercentual >= 100) {
    return { ...empty, error: 'Desconto deve ficar entre 0% e 100%.' };
  }
  try {
    await exigirPapel();
  } catch (e) {
    return { ...empty, error: (e as Error).message };
  }

  const dados = await carregarItensProposta(licitacaoId);
  if ('error' in dados) return { ...empty, error: dados.error };

  let r: ResultadoCalculo;
  try {
    r = calcularPropostaItens(dados.itens, {
      bdiPercentual: dados.bdi,
      descontoPercentual,
      descontoLinear,
    });
  } catch (e) {
    return { ...empty, bdi_edital: dados.bdi, error: (e as Error).message };
  }

  // Indicadores só de exibição (MO preservada / parcela descontável, com BDI)
  const fatorBdi = 1 + dados.bdi / 100;
  let mo = 0;
  let outros = 0;
  for (const it of r.itens) {
    mo += it.mo_unitario * it.quantidade * fatorBdi;
    outros += (it.pu_edital_sem_bdi - it.mo_unitario) * it.quantidade * fatorBdi;
  }

  return {
    ...r,
    ok: true,
    bdi_edital: dados.bdi,
    desconto_solicitado_pct: descontoPercentual,
    total_edital_com_bdi: r.total_edital,
    total_proposta_com_bdi: r.total_proposta,
    custo_mo_preservado: Math.round(mo * 100) / 100,
    custo_outros_descontavel: Math.round(outros * 100) / 100,
  };
}

// Cadastra a proposta no Orçafascio. Quem calcula o valor é o servidor (Edge
// Function, mesmo módulo de cálculo); daqui só vão o desconto, o aceite da MO
// estimada e, para admin, um valor manual com motivo.
export async function cadastrarPropostaOrcafascio(
  licitacaoId: string,
  descontoPercentual: number,
  opcoes: {
    aceitarMoEstimada?: boolean;
    /** Edital exige desconto linear → Ajuste RDC no Orçafascio. */
    descontoLinear?: boolean;
    valorOverride?: number;
    motivoOverride?: string;
  } = {},
): Promise<{
  ok?: boolean;
  error?: string;
  codigo?: string;
  budget_id?: string;
  budget_url?: string;
  valor_aplicado?: number;
  valor_calculado?: number;
  total_edital?: number;
  warnings?: string[];
  trace_id?: string;
  orientacao?: string | null;
}> {
  try {
    await exigirEdicaoLicitacao(licitacaoId);
  } catch (e) {
    return { error: (e as Error).message };
  }
  const supabase = await createClient();
  const { data: { session } } = await supabase.auth.getSession();
  if (!session) return { error: 'Não autenticado.' };

  const { data: creds } = await createAdminClient()
    .from('api_credentials')
    .select('id, metadata, escopo, owner_id')
    .eq('provider', 'orcafascio')
    .eq('ativo', true);
  const cred = (creds ?? []).find(
    (c) => (c.metadata as { auth_type?: string } | null)?.auth_type === 'web' &&
      (c.escopo !== 'pessoal' || c.owner_id === session.user.id),
  );
  if (!cred) return { error: 'Nenhuma credencial Orçafascio "web" disponível.' };

  const url = `${process.env.NEXT_PUBLIC_SUPABASE_URL}/functions/v1/orcafascio-cadastrar-proposta`;
  const res = await fetch(url, {
    method: 'POST',
    headers: {
      Authorization: `Bearer ${session.access_token}`,
      'Content-Type': 'application/json',
    },
    body: JSON.stringify({
      licitacao_id: licitacaoId,
      credential_id: cred.id,
      desconto_percentual: descontoPercentual,
      aceitar_mo_estimada: opcoes.aceitarMoEstimada === true,
      desconto_linear: opcoes.descontoLinear === true,
      ...(opcoes.valorOverride != null
        ? { valor_override: opcoes.valorOverride, motivo_override: opcoes.motivoOverride ?? '' }
        : {}),
    }),
  });
  const text = await res.text();
  let body: Record<string, unknown> = {};
  try { body = JSON.parse(text); } catch { /* resposta não-JSON */ }
  revalidatePath(`/licitacoes/${licitacaoId}`);

  if (!res.ok) {
    const det = (body.details ?? {}) as Record<string, unknown>;
    return {
      error: (body.error as string) ?? `Falha ao cadastrar a proposta (HTTP ${res.status}).`,
      codigo: det.codigo as string | undefined,
      trace_id: det.trace_id as string | undefined,
      orientacao: (det.orientacao as string | null | undefined) ?? null,
      budget_url: (det.budget_url as string | null | undefined) ?? undefined,
    };
  }
  return {
    ok: true,
    budget_id: body.budget_id as string,
    budget_url: body.budget_url as string,
    valor_aplicado: body.valor_aplicado as number,
    valor_calculado: body.valor_calculado as number,
    total_edital: body.total_edital as number,
    warnings: (body.warnings as string[]) ?? [],
    trace_id: body.trace_id as string,
  };
}

// Aprovação: só admin/aprovador, e não pode ser quem gerou a proposta (o
// banco confere isso de novo na RPC aprovar_proposta, que grava o snapshot
// imutável e trava a licitação).
export async function aprovarProposta(
  licitacaoId: string,
  motivo?: string,
): Promise<ActionResult> {
  let u;
  try {
    u = await exigirPapel(['admin', 'aprovador']);
  } catch (e) {
    return { error: (e as Error).message };
  }
  const { error } = await createAdminClient(u.id).rpc('aprovar_proposta', {
    p_licitacao_id: licitacaoId,
    p_aprovador: u.id,
    p_motivo: motivo?.trim() || null,
  });
  revalidatePath(`/licitacoes/${licitacaoId}`);
  if (error) return { error: error.message };
  return { ok: true };
}

// Reabre uma proposta aprovada como nova revisão (a aprovada fica guardada
// como "substituída").
export async function abrirNovaRevisao(
  licitacaoId: string,
  motivo: string,
): Promise<ActionResult> {
  let u;
  try {
    u = await exigirEdicaoLicitacao(licitacaoId);
  } catch (e) {
    return { error: (e as Error).message };
  }
  if (!motivo || motivo.trim().length < 10) {
    return { error: 'Explique o motivo da nova revisão (mínimo 10 caracteres).' };
  }
  const { error } = await createAdminClient(u.id).rpc('abrir_nova_revisao', {
    p_licitacao_id: licitacaoId,
    p_usuario: u.id,
    p_motivo: motivo.trim(),
  });
  revalidatePath(`/licitacoes/${licitacaoId}`);
  if (error) return { error: error.message };
  return { ok: true };
}

// Gera CSV pronto pra abrir no Excel/Google Sheets com a proposta detalhada.
// Separador ; (Excel pt-BR). Células de texto escapadas contra injeção de
// fórmula (=, +, -, @).
export async function exportPropostaCSV(
  licitacaoId: string,
  descontoPercentual: number,
): Promise<{ ok?: boolean; error?: string; csv?: string; filename?: string }> {
  const proposta = await calcularProposta(licitacaoId, descontoPercentual);
  if (proposta.error) return { error: proposta.error };

  const fmt = (n: number) => n.toFixed(2).replace('.', ',');
  const c = celulaCsv;

  const lines: string[] = [];
  lines.push([
    'Item', 'Descrição', 'Fonte', 'Código', 'Unidade', 'Qtd',
    'PU Edital (com BDI)', 'Total Edital', '% MO', 'Método MO',
    'PU Proposta (sem BDI)', 'PU Proposta (com BDI)', 'Total Proposta',
    'Desconto Efetivo %', 'Observação',
  ].join(';'));
  for (const it of proposta.itens) {
    lines.push([
      c(it.item_codigo), c(it.descricao), c(it.fonte), c(it.codigo), c(it.unidade),
      String(it.quantidade).replace('.', ','),
      fmt(it.pu_edital_com_bdi), fmt(it.total_edital), fmt(it.pct_mo), c(it.metodo_mo),
      fmt(it.pu_proposta_sem_bdi), fmt(it.pu_proposta_com_bdi), fmt(it.total_proposta),
      fmt(it.desconto_efetivo_item_pct), c(it.obs),
    ].join(';'));
  }
  lines.push('');
  lines.push(['RESUMO', '', '', '', '', '', '', fmt(proposta.total_edital_com_bdi), '', '', '', '',
    fmt(proposta.total_proposta_com_bdi), fmt(proposta.desconto_efetivo_global_pct),
    c(`Economia: ${fmt(proposta.economia)}`)].join(';'));
  lines.push(['', '', c(`BDI edital: ${fmt(proposta.bdi_edital ?? 0)}%`), '',
    c(`Desconto solicitado: ${fmt(descontoPercentual)}%`)].join(';'));
  lines.push(['', '', c(`MO preservada: ${fmt(proposta.custo_mo_preservado)}`), '',
    c(`Outros descontáveis: ${fmt(proposta.custo_outros_descontavel)}`)].join(';'));
  if (proposta.requer_aceite_mo_estimada) {
    lines.push(['', '', c(`Atenção: ${proposta.itens_mo_estimada} item(ns) com % de MO estimado por banco.`)].join(';'));
  }

  const csv = '\uFEFF' + lines.join('\r\n');
  const stamp = new Date().toISOString().slice(0, 10);
  const filename = `proposta_${licitacaoId.slice(0, 8)}_${descontoPercentual.toString().replace('.', '_')}pct_${stamp}.csv`;
  return { ok: true, csv, filename };
}

// Limpa o estado do Orçafascio pra esta licitação e volta o status pra
// criando_composicoes_edital (onde o botão MyBase fica visível novamente).
// Útil quando alguma chamada Orçafascio falhou no meio e o usuário quer
// retentar do zero sem ter que pedir reset via SQL.
//
// IMPORTANTE: NÃO toca em composicoes_extraidas / extracoes_ocr (dados da
// extração). NÃO deleta nada do MyBase ou do orçamento no Orçafascio web —
// isso o usuário precisa fazer manualmente (ou via API key, futura feature).
export async function resetOrcafascio(licitacaoId: string): Promise<ActionResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Não autenticado.' };

  const admin = createAdminClient();

  // 1) Limpa orcafascio_composition_id das composições próprias (pra que
  //    botão MyBase consiga recriar do zero, sem skip de idempotência)
  await admin
    .from('composicoes_extraidas')
    .update({ orcafascio_composition_id: null })
    .eq('licitacao_id', licitacaoId);

  // 2) Invalida sessão web cacheada (força login fresco no próximo retry)
  const { data: creds } = await admin
    .from('api_credentials')
    .select('id, metadata')
    .eq('provider', 'orcafascio')
    .eq('ativo', true);
  const credWebId = (creds ?? []).find(
    (c) => (c.metadata as { auth_type?: string } | null)?.auth_type === 'web',
  )?.id;
  if (credWebId) {
    await admin
      .from('orcafascio_sessoes')
      .delete()
      .eq('credential_id', credWebId);
  }

  // 3) Volta status pra criando_composicoes_edital (botão 1 fica visível).
  //    State machine só permite voltar via 'erro' intermediário.
  await admin
    .from('licitacoes')
    .update({ status: 'erro' })
    .eq('id', licitacaoId);
  const { error: e2 } = await admin
    .from('licitacoes')
    .update({
      status: 'criando_composicoes_edital',
      fase1_concluida_em: null,
    })
    .eq('id', licitacaoId);
  if (e2) return { error: `Falha ao resetar status: ${e2.message}` };

  revalidatePath(`/licitacoes/${licitacaoId}`);
  return { ok: true };
}

export async function resetToDraft(licitacaoId: string): Promise<ActionResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  // Volta pro estado inicial: status='rascunho' + apaga extracoes/composicoes
  // pra o user poder re-extrair do zero. Útil quando JSON do LLM veio
  // muito errado e precisa começar de novo.
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Não autenticado.' };
  const admin = createAdminClient();

  // Ordem: composicoes_extraidas antes de extracoes_ocr (FK NO ACTION).
  // composicao_propria_itens cascade-deleta com composicoes_extraidas.
  await admin.from('composicoes_extraidas').delete().eq('licitacao_id', licitacaoId);
  await admin.from('extracoes_ocr').delete().eq('licitacao_id', licitacaoId);
  // State machine: 'rascunho' só é alcançável via 'erro' a partir de
  // status downstream (aguardando_revisao_humana, fase1_concluida, etc).
  // Mesmo truque do resetToReview — passa por 'erro' (sempre permitido) e
  // depois vai pra 'rascunho' (sempre permitido a partir de 'erro').
  await admin
    .from('licitacoes')
    .update({ status: 'erro' })
    .eq('id', licitacaoId);
  // Zera campos preenchidos pelo cadastramento
  const { error } = await admin
    .from('licitacoes')
    .update({
      status: 'rascunho',
      fase1_concluida_em: null,
      orcafascio_orcamento_base_id: null,
      orcafascio_orcamento_base_codigo: null,
      cadastro_resumo: null,
    })
    .eq('id', licitacaoId);
  if (error) return { error: error.message };
  revalidatePath(`/licitacoes/${licitacaoId}`);
  return { ok: true };
}

/**
 * Volta pra etapa de revisão humana mantendo o JSON extraído.
 * Útil quando o cadastramento gerou problemas e o orçamentista quer
 * ajustar item específico do JSON sem perder o que já foi feito.
 *
 * Faz: zera cadastramento (composition_ids, budget_id, resumo) + volta status
 * pra 'aguardando_revisao_humana'. Preserva extracoes_ocr + composicoes_extraidas.
 */
export async function resetToReview(licitacaoId: string): Promise<ActionResult> {
  const negado = await negarEdicao(licitacaoId);
  if (negado) return { error: negado };
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return { error: 'Não autenticado.' };
  const admin = createAdminClient();

  // Limpa IDs de cadastramento mas mantém extração e composições extraídas
  await admin
    .from('composicoes_extraidas')
    .update({ orcafascio_composition_id: null })
    .eq('licitacao_id', licitacaoId);
  // State machine: precisa transitar via 'erro' pra chegar em
  // aguardando_revisao_humana de fase1_concluida (não há transição direta)
  await admin
    .from('licitacoes')
    .update({ status: 'erro' })
    .eq('id', licitacaoId);
  const { error } = await admin
    .from('licitacoes')
    .update({
      status: 'aguardando_revisao_humana',
      fase1_concluida_em: null,
      orcafascio_orcamento_base_id: null,
      orcafascio_orcamento_base_codigo: null,
      cadastro_resumo: null,
    })
    .eq('id', licitacaoId);
  if (error) return { error: error.message };
  // Invalida sessão web pra próximo cadastro fazer login fresco
  const { data: creds } = await admin
    .from('api_credentials')
    .select('id, metadata')
    .eq('provider', 'orcafascio')
    .eq('ativo', true);
  const credWebId = (creds ?? []).find(
    (c) => (c.metadata as { auth_type?: string } | null)?.auth_type === 'web',
  )?.id;
  if (credWebId) {
    await admin
      .from('orcafascio_sessoes')
      .delete()
      .eq('credential_id', credWebId);
  }
  revalidatePath(`/licitacoes/${licitacaoId}`);
  return { ok: true };
}

// Tipo compartilhado com a página
export interface ExtractedItem {
  item_codigo: string;
  nivel: number;
  pai: string | null;
  tipo: 'grupo' | 'servico';
  codigo: string | null;
  fonte: string | null;
  descricao: string;
  unidade: string | null;
  quantidade: number | null;
  preco_unitario_sem_bdi: number | null;
  preco_unitario_com_bdi: number | null;
  preco_total: number | null;
  composicao_propria?: {
    itens: Array<{
      classe: string;
      codigo: string | null;
      fonte: string;
      descricao: string;
      unidade: string | null;
      coeficiente: number;
      preco_unitario: number | null;
    }>;
  };
}
