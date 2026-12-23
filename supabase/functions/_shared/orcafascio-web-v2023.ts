// Helpers pra API interna /v2023/ do Orçafascio (cookie-based auth).
// Reverse-engineering documentado em docs/orcafascio-v2023-api.md.
// USAR COM CUIDADO: endpoints não-oficiais, podem mudar sem aviso.

import type { SupabaseClient } from 'https://esm.sh/@supabase/supabase-js@2.45.4';
import { logIntegration } from './audit.ts';
import { definirCampo, lerFormulario, lerPrecoBR, precoBR } from './formulario-html.ts';
import type { OrcafascioWebSession } from './orcafascio-web.ts';

const BASE = 'https://app.orcafascio.com';

// =============================================================================
// Tipos
// =============================================================================

export interface BudgetCreateInput {
  /** Curto pra appearance na listagem (ex.: nome do município) */
  codigo: string;
  /** Descrição completa do orçamento (ex.: título da licitação) */
  descricao: string;
  /** ID do cliente — opcional */
  cliente_id?: string;
  /** Categoria padrão (ex.: "Infraestruturas Esportivas - Reforma") */
  standard_category_name?: string;
  custom_category_name?: string;
  validity?: string;
  /** Permite insumos com preço zerado (default true) */
  insumos_zerados?: boolean;
  /** Auto-itemização (default true — Versão 2023) */
  version_2023?: boolean;
  mask_itemization?: boolean;
  /** Marca o orçamento como vinculado a licitação */
  licitacao?: boolean;
  /** 1=arredondar, 2=truncar 2 casas, 0=sem arredondamento */
  rounding_option?: 1 | 2 | 0;
}

export interface BudgetItemPhase {
  kind: 'phase';
  itemization: string;
  descr: string;
  parent_descr?: string;
  qty?: number;
}

export interface BudgetItemComposition {
  kind: 'composition';
  itemization: string;
  /** Banco fonte: SINAPI | SBC | SICRO3 | ORSE | SEINFRA | Emp (composição própria) */
  base: string;
  /** UUID gerado client-side (v4) */
  base_id: string;
  /** banco_id devolvido pela busca do Orçafascio; vazio para SINAPI e para Emp. */
  public_banco_id?: string;
  /** Código no banco (ex.: 88316 SINAPI, EDIT.PICOS.1.1 MyBase) */
  code: string;
  qty: number;
}

/** Insumo direto no orçamento: mesmo formato da composição, kind=resource
 * (add_item.js da tela manda new_items[i][kind]=resource). */
export interface BudgetItemResource extends Omit<BudgetItemComposition, 'kind'> {
  kind: 'resource';
}

export type BudgetItem = BudgetItemPhase | BudgetItemComposition | BudgetItemResource;

export interface BasesInput {
  atualizar_composicoes?: boolean;
  /** Cada banco. `estado` é opcional — só pra bancos com select de estado
   * no form (SINAPI/SBC/SICRO3/SETOP/EMBASA). Outros (ORSE/SEINFRA/etc.)
   * têm estado implícito; passar `estado` causa 500 no Orçafascio.
   * `nome` é o ID exato no form (incluindo 'SICRO3' com o 3, não 'SICRO'). */
  bancos: Array<{
    nome: string;
    estado?: string;    // UF (só pra bancos com select de estado)
    data: string;       // mm/aaaa ex.: "03/2026"
    exibir_relatorio?: boolean;
    rounding_option?: number;
  }>;
}

export interface BdiInput {
  /** Aplica BDI no preço final (true) ou no unitário (false). Default true. */
  no_final?: boolean;
  /** Percentual do BDI (ex.: 22.0) */
  bdi_manual: number;
  base_bdi?: number;
}

export interface LeisSociaisInput {
  /** false = não desonerado (default pra obras públicas com encargos embutidos) */
  desonerado?: boolean;
  charge_manual?: boolean;
  charge_hourly?: number;   // 113.78 típico não-desonerado
  charge_monthly?: number;
  horista?: number;
  mensalista?: number;
}

export class OrcafascioV2023Error extends Error {
  constructor(
    public readonly status: number,
    message: string,
    public readonly details?: unknown,
    public readonly endpoint?: string,
  ) {
    super(message);
    this.name = 'OrcafascioV2023Error';
  }
}

// =============================================================================
// CSRF
// =============================================================================

/** Busca o authenticity_token (CSRF do Rails) a partir do meta tag da página.
 * Se a sessão expirou silenciosamente (302→/login), retorna `null` pra o
 * caller poder refazer login. Não joga: caller decide refresh ou erro final. */
export async function fetchCsrfToken(session: OrcafascioWebSession): Promise<string | null> {
  const r = await fetch(`${BASE}/orc/orcamentos/new`, {
    method: 'GET',
    headers: {
      Cookie: session.cookie_header,
      'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
      Accept: 'text/html',
    },
    redirect: 'manual',
  });
  const location = r.headers.get('location') ?? '';
  if ((r.status === 302 || r.status === 303) && location.includes('/login')) {
    // Sessão expirou no servidor (load balancer/AWSALB ou logout silencioso).
    // Retorna null pra caller refazer login.
    return null;
  }
  const html = await r.text();
  const m = html.match(/<meta\s+name=["']csrf-token["']\s+content=["']([^"']+)["']/i);
  if (!m) {
    throw new OrcafascioV2023Error(
      r.status,
      'CSRF token não encontrado em /orc/orcamentos/new',
      { status: r.status, location, body_excerpt: html.slice(0, 300) },
    );
  }
  return m[1];
}

// =============================================================================
// Fetch genérico v2023 (form-urlencoded + cookie + audit log)
// =============================================================================

interface OpContext {
  admin: SupabaseClient;
  session: OrcafascioWebSession;
  credentialId: string;
  callerUserId: string;
  csrfToken: string;
  licitacaoId?: string | null;
  traceId?: string;
}

async function postForm<T = unknown>(
  ctx: OpContext,
  path: string,
  formData: Record<string, string>,
  endpointLabel: string,
): Promise<T> {
  const url = path.startsWith('http') ? path : `${BASE}${path}`;
  const startedAt = Date.now();

  // Rails espera `utf8=✓` (force-encoding marker) E o authenticity_token.
  // Sem o utf8, alguns controllers (incl. update_bases) retornam 500 silencioso.
  const body = new URLSearchParams({
    utf8: '✓',
    authenticity_token: ctx.csrfToken,
    ...formData,
  });

  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Cookie: ctx.session.cookie_header,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      'X-Requested-With': 'XMLHttpRequest',
      Accept: 'application/vnd.api+json, application/json, text/html, */*',
      Origin: BASE,
      Referer: `${BASE}/orc/orcamentos`,
      'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
    },
    body: body.toString(),
    redirect: 'manual',
  });

  const rawText = await response.text();
  let json: unknown = null;
  try {
    json = rawText ? JSON.parse(rawText) : null;
  } catch {
    json = null;
  }

  await logIntegration(ctx.admin, {
    user_id: ctx.callerUserId,
    licitacao_id: ctx.licitacaoId ?? null,
    provider: 'orcafascio',
    endpoint: url,
    metodo_http: 'POST',
    request_payload: {
      // Não loga body completo — pode ter dados sensíveis. Só nomes dos campos.
      field_names: Object.keys(formData),
      n_fields: Object.keys(formData).length,
    },
    response_status: response.status,
    response_payload: json ?? { raw: rawText.slice(0, 500) },
    duracao_ms: Date.now() - startedAt,
    trace_id: ctx.traceId ?? null,
  });

  // 302 com Location é normal (Rails redirect after create)
  if (response.status === 302 || response.status === 303) {
    const location = response.headers.get('location');
    return { __redirect: location } as T;
  }
  if (response.status < 200 || response.status >= 300) {
    throw new OrcafascioV2023Error(
      response.status,
      `${endpointLabel} respondeu ${response.status}.`,
      json ?? rawText.slice(0, 500),
      url,
    );
  }
  return (json ?? { raw: rawText }) as T;
}

// =============================================================================
// Endpoints
// =============================================================================

/** Cria um novo orçamento. Retorna o budget_id extraído do redirect. */
export async function createBudget(
  ctx: OpContext,
  input: BudgetCreateInput,
): Promise<{ budget_id: string }> {
  const data: Record<string, string> = {
    'orc_orcamento[codigo]': input.codigo,
    'orc_orcamento[descricao]': input.descricao,
    'orc_orcamento[cliente_id]': input.cliente_id ?? '',
    'orc_orcamento[standard_category_name]': input.standard_category_name ?? '',
    'orc_orcamento[custom_category_name]': input.custom_category_name ?? '',
    'orc_orcamento[validity]': input.validity ?? '',
    'orc_orcamento[insumos_zerados]': input.insumos_zerados !== false ? '1' : '0',
    'orc_orcamento[version_2023]': input.version_2023 !== false ? '1' : '0',
    'orc_orcamento[mask_itemization]': input.mask_itemization !== false ? '1' : '0',
    'orc_orcamento[licitacao]': input.licitacao ? '1' : '0',
    'orc_orcamento[rounding_option]': String(input.rounding_option ?? 1),
  };

  const result = await postForm<{ __redirect?: string | null }>(
    ctx,
    '/orc/orcamentos',
    data,
    'createBudget',
  );

  // Resposta esperada: 302 → /orc/orcamentos/{id}/new_passo_2
  const loc = result.__redirect ?? '';
  const m = loc.match(/\/orc\/orcamentos\/([a-f0-9]{24})/);
  if (!m) {
    // Caso especial: Rails redireciona pra /orc/orcamentos/new (sem id)
    // quando o form falha alguma validação (geralmente código duplicado
    // — orçamento com mesmo "codigo" já existe na empresa).
    if (loc.endsWith('/orc/orcamentos/new') || loc.endsWith('/orcamentos')) {
      throw new OrcafascioV2023Error(
        422,
        `createBudget: Orçafascio rejeitou o orçamento (provável código duplicado "${input.codigo}"). ` +
          `Espere alguns segundos e tente novamente, ou apague no Orçafascio o orçamento com esse código antes de retry.`,
        { redirect: loc, codigo: input.codigo },
      );
    }
    throw new OrcafascioV2023Error(
      0,
      'createBudget: não consegui extrair budget_id do redirect',
      { redirect: loc, result },
    );
  }
  return { budget_id: m[1] };
}

/** Atualiza BDI do orçamento.
 * IMPORTANTE: a URL real do form é `/orc/orcamentos/update_bdi?id=...`
 * (NÃO `/v2023/orc/...`). Fields são strings 'true'/'false', e o valor do
 * BDI vai num input com `name="0"` (sim, literalmente "0"). Inspeção do
 * HTML do Orçafascio confirmou esse layout. */
export async function updateBdi(
  ctx: OpContext,
  budgetId: string,
  input: BdiInput,
): Promise<void> {
  await postForm(
    ctx,
    `/orc/orcamentos/update_bdi?id=${budgetId}`,
    {
      // Radio: 'true' = BDI incide no preço final do orçamento (default Orçafascio).
      // 'false' = incide no unitário (recomendado pelo TCU). Mantemos 'true' por compat.
      no_final: input.no_final !== false ? 'true' : 'false',
      // Checkbox bdi_manual — marca pra liberar o campo manual.
      bdi_manual: 'true',
      // Select base_bdi vazio = informar manualmente em vez de pegar BDI cadastrado.
      base_bdi: '',
      // Campo manual: name="0" — onde vai o número do BDI (formato BR aceita ponto ou vírgula).
      '0': String(input.bdi_manual),
    },
    'updateBdi',
  );
}

/** Atualiza leis sociais (encargos) do orçamento.
 * Fields são radios com value 'true'/'false' (não 1/0). charge_hourly/charge_monthly
 * não existem no form — só horista/mensalista. */
export async function updateLeisSociais(
  ctx: OpContext,
  budgetId: string,
  input: LeisSociaisInput,
): Promise<void> {
  await postForm(
    ctx,
    `/v2023/orc/orcamentos/update_leis_sociais?id=${budgetId}`,
    {
      desonerado: input.desonerado ? 'true' : 'false',
      // charge_manual=true ativa os campos horista/mensalista pra valor manual
      charge_manual: 'true',
      // calcular=false não dispara recálculo automático (mantém os valores)
      calcular: 'false',
      horista: String(input.horista ?? input.charge_hourly ?? 113.78),
      mensalista: String(input.mensalista ?? input.charge_monthly ?? 71.59),
    },
    'updateLeisSociais',
  );
}

/** Lê o form de bases (GET na página do orçamento) e devolve o valor padrão
 * (option SELECTED ou primeira option) de cada `{banco}_data` e `{banco}_estado`.
 * É preciso enviar o form COMPLETO pra updateBases — mandar só alguns campos
 * faz o Rails crashar com 500 (controller itera sobre todos os bancos
 * conhecidos e quebra se faltar param). */
interface FormBases {
  banks: string[];
  defaults: Record<string, { data?: string; estado?: string }>;
  /** Todas as opções de cada select (versões e UFs disponíveis). */
  opcoes: Record<string, { data: string[]; estado: string[] }>;
  /** Bancos com o checkbox "exibir relatório" marcado (= ativos no orçamento). */
  ativos: string[];
}

async function fetchBasesFormDefaults(
  ctx: OpContext,
  budgetId: string,
): Promise<FormBases> {
  const r = await fetch(`${BASE}/orc/orcamentos/${budgetId}`, {
    method: 'GET',
    headers: {
      Cookie: ctx.session.cookie_header,
      'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
      Accept: 'text/html',
    },
    redirect: 'manual',
  });
  const html = await r.text();
  // Extrai o form id="my_form" (form de bases)
  const m = html.match(/<form\s+id="my_form"[\s\S]*?<\/form>/);
  if (!m) {
    throw new OrcafascioV2023Error(
      r.status,
      'Form id="my_form" não encontrado na página do orçamento — não dá pra ler defaults dos bancos.',
      { excerpt: html.slice(0, 300) },
    );
  }
  const form = m[0];
  const banks = new Set<string>();
  const defaults: Record<string, { data?: string; estado?: string }> = {};
  const opcoes: Record<string, { data: string[]; estado: string[] }> = {};
  // Orçafascio mistura aspas simples e duplas no HTML. Aceita as duas.
  const Q = `["']`;
  const selectRe = new RegExp(
    `<select[^>]+name=${Q}([^"']+?)_(data|estado)${Q}[^>]*>([\\s\\S]*?)<\\/select>`,
    'g',
  );
  let sm: RegExpExecArray | null;
  while ((sm = selectRe.exec(form)) !== null) {
    const bank = sm[1];
    const field = sm[2] as 'data' | 'estado';
    const optionsHtml = sm[3];
    const selectedRe = new RegExp(`<option[^>]*value=${Q}([^"']+)${Q}[^>]*selected`);
    const firstRe = new RegExp(`<option[^>]*value=${Q}([^"']+)${Q}`);
    const todasRe = new RegExp(`<option[^>]*value=${Q}([^"']+)${Q}`, 'g');
    const value = optionsHtml.match(selectedRe)?.[1] ?? optionsHtml.match(firstRe)?.[1];
    if (!value) continue;
    banks.add(bank);
    if (!defaults[bank]) defaults[bank] = {};
    defaults[bank][field] = value;
    if (!opcoes[bank]) opcoes[bank] = { data: [], estado: [] };
    let om: RegExpExecArray | null;
    while ((om = todasRe.exec(optionsHtml)) !== null) opcoes[bank][field].push(om[1]);
  }
  // Também coleta nomes dos bancos via checkboxes (caso algum banco só tenha relatorio)
  const cbRe = new RegExp(
    `<input[^>]+type=${Q}checkbox${Q}[^>]+name=${Q}([^"']+?)_exibir_relatorio${Q}[^>]*>`,
    'g',
  );
  const ativos: string[] = [];
  while ((sm = cbRe.exec(form)) !== null) {
    banks.add(sm[1]);
    if (/\bchecked\b/i.test(sm[0])) ativos.push(sm[1]);
  }
  return { banks: Array.from(banks), defaults, opcoes, ativos };
}

/** "MM/AAAA" → número comparável (AAAAMM); outros formatos → null. */
function chaveMesAno(v: string): number | null {
  const m = v.match(/^(\d{1,2})\/(\d{4})$/);
  return m ? Number(m[2]) * 100 + Number(m[1]) : null;
}

/**
 * Escolhe uma versão que EXISTE no select do Orçafascio. Pedido que não
 * existe (ex.: ORSE 08/2026 quando a última é 07/2026) era aceito em silêncio
 * pelo form e o banco ficava fora do orçamento — e todos os itens dele junto.
 */
function escolherVersao(
  pedida: string | undefined,
  disponiveis: string[],
  padrao: string | undefined,
): { usada: string | undefined; motivo: string | null } {
  if (disponiveis.length === 0) return { usada: pedida ?? padrao, motivo: null };
  if (pedida && disponiveis.includes(pedida)) return { usada: pedida, motivo: null };
  // Mesmo valor com zero à esquerda diferente ("7/2026" vs "07/2026", "28" vs "028").
  if (pedida) {
    const norm = (x: string) => x.replace(/^0+/, '').replace(/\/0+/, '/');
    const igual = disponiveis.find((d) => norm(d) === norm(pedida));
    if (igual) return { usada: igual, motivo: null };
  }
  const alvo = pedida ? chaveMesAno(pedida) : null;
  if (alvo != null) {
    const anteriores = disponiveis
      .map((d) => ({ d, k: chaveMesAno(d) }))
      .filter((x): x is { d: string; k: number } => x.k != null && x.k <= alvo)
      .sort((a, b) => b.k - a.k);
    if (anteriores.length > 0) {
      return { usada: anteriores[0].d, motivo: `versão ${pedida} não existe no Orçafascio; usada a anterior mais próxima (${anteriores[0].d})` };
    }
  }
  const usada = padrao ?? disponiveis[0];
  return {
    usada,
    motivo: pedida
      ? `versão ${pedida} não existe no Orçafascio; usada ${usada}`
      : `edital não informa a versão; usada ${usada}`,
  };
}

export interface ResultadoBases {
  /** Bancos pedidos que ficaram ativos no orçamento (relido do form). */
  ativos: string[];
  /** Bancos pedidos que NÃO ficaram ativos. */
  nao_ativados: string[];
  /** Versões trocadas porque a pedida não existe. */
  ajustes: Array<{ banco: string; pedida: string | null; usada: string | null; motivo: string }>;
  /** Versão efetivamente enviada por banco. */
  versoes: Record<string, string | null>;
}

/** Atualiza bases (bancos de referência: SINAPI/SICRO3/ORSE/...).
 * Faz GET no orçamento pra ler defaults de todos os bancos, e MERGE com
 * os overrides em `input.bancos`. Submete o form COMPLETO (~70 campos) —
 * Orçafascio retorna 500 se receber só parte dos bancos. Depois relê o form
 * e informa quais bancos realmente ficaram ativos. */
export async function updateBases(
  ctx: OpContext,
  budgetId: string,
  input: BasesInput,
): Promise<ResultadoBases> {
  const { banks: allBanks, defaults, opcoes } = await fetchBasesFormDefaults(ctx, budgetId);

  const overridesByName = new Map<string, BasesInput['bancos'][number]>();
  for (const b of input.bancos) overridesByName.set(b.nome, b);

  const ajustes: ResultadoBases['ajustes'] = [];
  const versoes: Record<string, string | null> = {};
  const data: Record<string, string> = {
    // Radio com valor JSON-stringified (não 1/0). Default: atualiza tudo.
    atualizar_composicoes: input.atualizar_composicoes !== false
      ? '{"atualizar_comp":true,"atualizar_ins":true}'
      : '{"atualizar_comp":false,"atualizar_ins":false}',
  };
  for (const bank of allBanks) {
    const override = overridesByName.get(bank);
    const def = defaults[bank] ?? {};
    // exibir_relatorio: true pros bancos que o user pediu, false pros outros
    data[`${bank}_exibir_relatorio`] = override
      ? override.exibir_relatorio !== false ? 'true' : 'false'
      : 'false';
    // estado: usa override se tiver (e existir no select), senão default do form
    let estado = override?.estado ?? def.estado;
    const ufs = opcoes[bank]?.estado ?? [];
    if (estado && ufs.length > 0 && !ufs.includes(estado)) estado = def.estado;
    if (estado) data[`${bank}_estado`] = estado;
    // data: só versões que existem no select
    let dataValue = def.data;
    if (override) {
      const esc = escolherVersao(override.data || undefined, opcoes[bank]?.data ?? [], def.data);
      dataValue = esc.usada;
      versoes[bank] = esc.usada ?? null;
      if (esc.motivo) ajustes.push({ banco: bank, pedida: override.data || null, usada: esc.usada ?? null, motivo: esc.motivo });
    }
    if (dataValue) data[`${bank}_data`] = dataValue;
    if (override?.rounding_option != null) {
      data[`${bank}_rounding_option`] = String(override.rounding_option);
    }
  }
  for (const b of input.bancos) {
    if (!allBanks.includes(b.nome)) {
      ajustes.push({ banco: b.nome, pedida: b.data || null, usada: null, motivo: 'banco não existe no formulário de bases do Orçafascio' });
    }
  }

  await postForm(
    ctx,
    `/v2023/bud/budgets/${budgetId}/update_bases`,
    data,
    'updateBases',
  );

  // Relê: o form aceita valores inválidos sem erro e simplesmente não ativa
  // o banco. Só dá pra saber relendo.
  let ativosAgora: string[] = [];
  try {
    ativosAgora = (await fetchBasesFormDefaults(ctx, budgetId)).ativos;
  } catch {
    ativosAgora = [];
  }
  const pedidos = input.bancos.map((b) => b.nome);
  return {
    ativos: pedidos.filter((n) => ativosAgora.includes(n)),
    nao_ativados: ativosAgora.length > 0 ? pedidos.filter((n) => !ativosAgora.includes(n)) : [],
    ajustes,
    versoes,
  };
}

/**
 * Adiciona N itens (etapas, sub-etapas, composições) ao orçamento numa
 * única request. CHAVE pra performance — em vez de N round-trips, manda tudo
 * de uma vez.
 */
export async function addItemsBatch(
  ctx: OpContext,
  budgetId: string,
  items: BudgetItem[],
): Promise<void> {
  if (items.length === 0) return;
  // Mesmo formato da tela (add_item.js → SaveNemItem_post): um process_id por
  // envio, que o Orçafascio usa para devolver o resultado da fila.
  const data: Record<string, string> = { process_id: uuidv4() };
  items.forEach((it, idx) => {
    const p = `new_items[${idx}]`;
    data[`${p}[kind]`] = it.kind;
    data[`${p}[itemization]`] = it.itemization;
    data[`${p}[qty]`] = String(it.qty ?? 1);
    if (it.kind === 'phase') {
      data[`${p}[descr]`] = it.descr;
      data[`${p}[parent_descr]`] = it.parent_descr ?? '';
    } else {
      // composition | resource
      data[`${p}[base]`] = it.base;
      data[`${p}[base_id]`] = it.base_id;
      data[`${p}[public_banco_id]`] = it.public_banco_id ?? '';
      data[`${p}[code]`] = it.code;
    }
  });
  await postForm(
    ctx,
    `/v2023/bud/budgets/${budgetId}/items/`,
    data,
    `addItemsBatch(${items.length})`,
  );
}

// =============================================================================
// Helpers
// =============================================================================

/**
 * Duplica um orçamento como a tela faz (modal "Copiar Orçamento", 23/12/2026):
 * POST /orc/orcamentos/copiar?id={origem} com o formulário da página —
 * utf8, authenticity_token e **descricao** ("Descrição para a cópia").
 *
 * Antes o OrçaPav mandava o formulário VAZIO, como XHR: o Orçafascio criava a
 * cópia sem descrição e ela respondia 500 para sempre (TESTE BATALHA, cópias
 * 6b2bd835… e 6b2bd896… — o original abre, as cópias não). Agora lê o
 * formulário da página do orçamento e envia como o navegador.
 */
export async function copyBudget(
  ctx: OpContext,
  sourceBudgetId: string,
  descricao?: string,
): Promise<{ budget_id: string }> {
  const pagina = await getCru(ctx, `/orc/orcamentos/${sourceBudgetId}`);
  if (pagina.status !== 200) {
    throw new OrcafascioV2023Error(pagina.status, `copyBudget: o orçamento de origem não abriu (${pagina.status}).`,
      { location: pagina.location }, `/orc/orcamentos/${sourceBudgetId}`);
  }
  const form = lerFormulario(pagina.texto, `copiar?id=${sourceBudgetId}`);
  if (!form) {
    throw new OrcafascioV2023Error(200, 'copyBudget: o formulário "Copiar Orçamento" não veio na página.',
      { trecho: pagina.texto.slice(0, 200) }, `/orc/orcamentos/${sourceBudgetId}`);
  }
  const padrao = form.campos.find(([k]) => k === 'descricao')?.[1] ?? '';
  definirCampo(form, 'descricao', (descricao ?? padrao) || `Cópia de ${sourceBudgetId}`);
  const r = await postCampos(ctx, form.action, form.campos, 'copyBudget', { origem: sourceBudgetId });
  const loc = r.location ?? '';
  const m = loc.match(/\/orc\/orcamentos\/([a-f0-9]{24})/);
  if (!(r.status === 302 || r.status === 303) || !m || m[1] === sourceBudgetId) {
    throw new OrcafascioV2023Error(
      r.status,
      `copyBudget: o Orçafascio não devolveu o orçamento novo (status ${r.status}, loc=${loc || 'nenhum'})`,
      { redirect: loc, source: sourceBudgetId, trecho: r.texto.slice(0, 200) },
    );
  }
  return { budget_id: m[1] };
}

/** "Ajustar valor" do Orçafascio: aplica um fator linear sobre todos os
 * itens do orçamento até bater o valor final desejado. Endpoint em 2 passos:
 *   - GET /v2023/orc/orcamentos/{id}/ajustar_valor_passo_1 (form com input final_price)
 *   - POST /v2023/orc/orcamentos/{id}/ajustar_valor_passo_2 (aplica o ajuste)
 *
 * ATENÇÃO: o ajuste é linear sobre TODOS os custos (inclui MO). Pra atender
 * a regra de licitação "desconto não incide sobre MO", o `valorFinal` deve
 * ser pré-calculado pelo nosso backend já respeitando a MO; aceitamos que a
 * distribuição interna no Orçafascio fique levemente "errada" (descontando
 * MO proporcionalmente), mas o total final bate com nosso cálculo. */
export async function ajustarValor(
  ctx: OpContext,
  budgetId: string,
  valorFinal: number,
): Promise<void> {
  // REVERTIDO pra implementação simples (commit bf6f749). Tentativa de
  // implementar passo_1 + passo_2 (commit 084dd1b) CORROMPEU todos os
  // novos budgets (500 ao abrir). Causa raiz desconhecida ainda — pode
  // ser URL errada, cookies, ou interação com o backend Rails que cria
  // estado inconsistente.
  //
  // Versão atual: só POST do passo_2. Sabidamente:
  // - Funciona em ~70% das chamadas (proposta usa há semanas com sucesso)
  // - Às vezes retorna 200 mas é no-op
  // - Raramente corrompe o budget (visto em casos isolados, não sistêmico)
  //
  // Pra forçar total quando o auto falhar, OrçaPav AI tem o botão
  // "Forçar total" que chama orcafascio-ajustar-total.
  await postForm(
    ctx,
    `/v2023/orc/orcamentos/${budgetId}/ajustar_valor_passo_2`,
    {
      final_price: valorFinal.toFixed(2),
    },
    'ajustarValor',
  );
}

/** Resultado cru de um POST de formulário, sem interpretar o status. */
export interface RespostaForm {
  status: number;
  location: string | null;
  texto: string;
}

async function postFormCru(
  ctx: OpContext,
  path: string,
  formData: Record<string, string>,
  endpointLabel: string,
): Promise<RespostaForm> {
  const url = path.startsWith('http') ? path : `${BASE}${path}`;
  const startedAt = Date.now();
  const response = await fetch(url, {
    method: 'POST',
    headers: {
      Cookie: ctx.session.cookie_header,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Accept: 'text/html,application/xhtml+xml',
      Origin: BASE,
      Referer: `${BASE}/orc/orcamentos`,
      'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
    },
    body: new URLSearchParams({ utf8: '✓', authenticity_token: ctx.csrfToken, ...formData }).toString(),
    redirect: 'manual',
  });
  const texto = await response.text();
  const location = response.headers.get('location');
  await logIntegration(ctx.admin, {
    user_id: ctx.callerUserId,
    licitacao_id: ctx.licitacaoId ?? null,
    provider: 'orcafascio',
    endpoint: url,
    metodo_http: 'POST',
    request_payload: { operacao: endpointLabel, field_names: Object.keys(formData) },
    response_status: response.status,
    response_payload: { location, raw: texto.slice(0, 500) },
    duracao_ms: Date.now() - startedAt,
    trace_id: ctx.traceId ?? null,
  });
  return { status: response.status, location, texto };
}

export interface PassoAjuste {
  passo: number;
  action: string;
  status: number;
  location: string | null;
  campos: string[];
  botoes: string[];
  titulo: string | null;
}

export interface ResultadoAjuste extends RespostaForm {
  passos: PassoAjuste[];
  total_antes: number | null;
  total_depois: number | null;
}

async function getCru(ctx: OpContext, path: string): Promise<RespostaForm> {
  const url = path.startsWith('http') ? path : `${BASE}${path}`;
  const r = await fetch(url, {
    method: 'GET',
    headers: { Cookie: ctx.session.cookie_header, 'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)', Accept: 'text/html,application/xhtml+xml' },
    redirect: 'manual',
  });
  return { status: r.status, location: r.headers.get('location'), texto: await r.text() };
}

/** POST com os pares exatos do formulário (o token e o utf8 já vêm nele). */
async function postCampos(ctx: OpContext, path: string, campos: [string, string][], rotulo: string, extra: Record<string, unknown>): Promise<RespostaForm> {
  const url = path.startsWith('http') ? path : `${BASE}${path}`;
  const inicio = Date.now();
  const corpo = new URLSearchParams();
  for (const [k, v] of campos) corpo.append(k, v);
  if (!campos.some(([k]) => k === 'authenticity_token')) corpo.append('authenticity_token', ctx.csrfToken);
  const r = await fetch(url, {
    method: 'POST',
    headers: {
      Cookie: ctx.session.cookie_header,
      'Content-Type': 'application/x-www-form-urlencoded; charset=UTF-8',
      Accept: 'text/html,application/xhtml+xml',
      Origin: BASE,
      Referer: url,
      'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
    },
    body: corpo.toString(),
    redirect: 'manual',
  });
  const texto = await r.text();
  const location = r.headers.get('location');
  await logIntegration(ctx.admin, {
    user_id: ctx.callerUserId,
    licitacao_id: ctx.licitacaoId ?? null,
    provider: 'orcafascio',
    endpoint: url,
    metodo_http: 'POST',
    request_payload: { operacao: rotulo, campos: campos.filter(([k]) => k !== 'authenticity_token'), ...extra },
    response_status: r.status,
    response_payload: { location, titulo: tituloPasso(texto), alerta: alertaPagina(texto), raw: texto.slice(0, 300) },
    duracao_ms: Date.now() - inicio,
    trace_id: ctx.traceId ?? null,
  });
  return { status: r.status, location, texto };
}

const tituloPasso = (html: string) =>
  html.match(/<a class="selected"><span class="h2">([^<]+)<\/span><span class="label">([^<]+)</)?.slice(1).join(' — ') ??
    html.match(/<h4>([^<]{3,120})<\/h4>/)?.[1] ?? null;
const alertaPagina = (html: string) =>
  html.match(/class="[^"]*(?:alert|error|notice)[^"]*"[^>]*>([\s\S]{0,300}?)<\//)?.[1]?.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim() ?? null;
const totalDaPagina = (html: string) => {
  const m = html.match(/id="total"[^>]*>([^<]+)</);
  return m ? lerPrecoBR(m[1]) : null;
};

/**
 * "Ajustar valor" do Orçafascio feito como o navegador faz (23/12/2026).
 *
 * A tela é um ASSISTENTE de 5 passos — 1 opções, 2 seleção da mão de obra,
 * 3 prévia, 4 salvar ajuste, 5 ajuste fino — e o botão do passo 1 é
 * "Próximo >>". Antes o OrçaPav mandava um POST só para o passo 2 com
 * final_price "1975068.36" e tratava isso como ajuste aplicado: o Orçafascio
 * parava na seleção da mão de obra e nada era salvo ("às vezes funciona").
 *
 * Agora: abre o passo 1, escolhe "Somente Preços" (type=3 — não mexe na mão
 * de obra, Acórdão 938/2014 TCU, regra da readequada Pavcon), "Valores
 * absolutos" (report_pct=false) e o valor no formato da tela ("1.975.068,36");
 * depois envia cada formulário que o Orçafascio devolver com as opções que ele
 * já traz marcadas, como quem clica "Próximo" até o fim. Cada passo vai para o
 * audit_log. No fim relê o total e exige que tenha mudado para perto do alvo.
 */
export async function ajustarValorEstrito(
  ctx: OpContext,
  budgetId: string,
  valorFinal: number,
  /** pct: usa "Descontar X%" da própria tela (report_pct=true) em vez de valor
   * absoluto; valorFinal é ignorado.
   * tipo: 3 = "Somente Preços" (padrão; não mexe nos insumos de mão de obra,
   * Acórdão 938/2014 TCU), 4 = "Ajuste RDC" (mexe em tudo, inclusive MO).
   * Com tipo 3 e pct, o total cai MENOS que pct% (a MO fica igual): o alvo
   * exato não é conhecido antes, então a conferência é "caiu, e no máximo pct%". */
  opcoes: {
    pct?: number; tipo?: 3 | 4; descontavel?: number;
    /** Teto: o total final não pode passar de valorFinal (valor do órgão).
     * Mira R$ 0,50 abaixo e só aceita resultado ≤ valorFinal. */
    teto?: boolean;
  } = {},
): Promise<ResultadoAjuste> {
  const base = `/v2023/orc/orcamentos/${budgetId}`;
  const tipo = opcoes.tipo ?? 3;
  const erro = (status: number, msg: string, details: unknown) =>
    new OrcafascioV2023Error(status, `Ajustar valor não foi aplicado: ${msg}.`, details, `${base}/ajustar_valor_passo_1`);

  if (opcoes.pct != null) {
    const r = await umaPassadaAjuste(ctx, budgetId, tipo, { pct: opcoes.pct }, erro);
    const alvo = Math.round(r.total_antes! * (1 - opcoes.pct / 100) * 100) / 100;
    const tol = Math.max(1, alvo * 0.005);
    const ok = r.total_depois != null && (tipo === 3
      ? r.total_depois < r.total_antes! - 0.005 && r.total_depois >= alvo - tol
      : Math.abs(r.total_depois - alvo) <= tol);
    if (!ok) throw erro(200, `o total ficou em ${fmt(r.total_depois)} (antes ${fmt(r.total_antes)}, alvo ${precoBR(alvo)})`, r);
    return r;
  }

  // Valor absoluto. Com "Somente Preços" o Orçafascio calcula o percentual
  // sobre o TOTAL (antes − alvo)/antes e aplica só nos itens que não são mão de
  // obra: o total cai menos que o pedido (Batalha 23/12/2026: pediu 443.542,84,
  // ficou 452.961,99). Por isso o ajuste é feito em passadas: a primeira revela
  // quanto do orçamento é descontável; as seguintes pedem um valor mais baixo
  // para o que falta cair, até o total bater.
  const teto = opcoes.teto === true;
  const limite = valorFinal;
  if (teto) valorFinal = Math.round((valorFinal - 0.5) * 100) / 100;
  const tolFinal = teto ? 1 : Math.max(1, valorFinal * 0.0002);
  const passos: PassoAjuste[] = [];
  let pedido = valorFinal;
  let antesOriginal: number | null = null;
  let r: ResultadoAjuste | null = null;
  for (let passada = 1; passada <= (teto ? 6 : 4); passada++) {
    // Na primeira passada, se a parte descontável (sem MO, com BDI) é
    // conhecida, já pede o valor que faz o total cair o que falta.
    if (passada === 1 && tipo === 3 && opcoes.descontavel != null && opcoes.descontavel > 0) {
      const p1 = await getCru(ctx, `${base}/ajustar_valor_passo_1`);
      const atual = p1.status === 200 ? totalDaPagina(p1.texto) : null;
      if (atual != null && atual > valorFinal) {
        const corrigido = Math.round((atual - (atual - valorFinal) * atual / opcoes.descontavel) * 100) / 100;
        if (corrigido > 0) pedido = corrigido;
      }
    }
    r = await umaPassadaAjuste(ctx, budgetId, tipo, { valorFinal: pedido }, erro);
    passos.push(...r.passos);
    antesOriginal ??= r.total_antes;
    const antes = r.total_antes, depois = r.total_depois;
    if (antes == null || depois == null) throw erro(200, 'não li o total no Orçafascio', { passos });
    const falta = depois - valorFinal;
    if ((Math.abs(falta) <= tolFinal && (!teto || depois <= limite)) || (tipo === 4 && !teto)) break;
    // fração aplicada nesta passada e parte descontável que ela revelou
    const fracao = (antes - pedido) / antes;
    const caiu = antes - depois;
    if (Math.abs(fracao) < 1e-9 || Math.abs(caiu) < 0.005) break;
    const descontavelDepois = caiu / fracao - caiu;
    if (!(descontavelDepois > 0)) break;
    pedido = Math.round((depois - falta * depois / descontavelDepois) * 100) / 100;
    if (!(pedido > 0)) break;
  }
  const depois = r!.total_depois;
  const tolAceite = Math.max(1, valorFinal * 0.002);
  if (depois == null || Math.abs(depois - valorFinal) > tolAceite || (teto && depois > limite)) {
    throw erro(200, `o total ficou em ${fmt(depois)} (antes ${fmt(antesOriginal)}, alvo ${precoBR(valorFinal)})`,
      { passos, total_antes: antesOriginal, total_depois: depois });
  }
  return { ...r!, passos, total_antes: antesOriginal, total_depois: depois };
}

const fmt = (v: number | null) => (v == null ? '?' : precoBR(v));

/** Uma ida completa pelo assistente "Ajustar valor" (passo 1 → fim) e a releitura do total. */
async function umaPassadaAjuste(
  ctx: OpContext,
  budgetId: string,
  tipo: 3 | 4,
  alvo: { pct?: number; valorFinal?: number },
  erro: (status: number, msg: string, details: unknown) => OrcafascioV2023Error,
): Promise<ResultadoAjuste> {
  const base = `/v2023/orc/orcamentos/${budgetId}`;
  const p1 = await getCru(ctx, `${base}/ajustar_valor_passo_1`);
  if (p1.status !== 200) {
    throw erro(p1.status, (p1.location ?? '').includes('/login') ? 'sessão do Orçafascio expirou' : `o passo 1 respondeu ${p1.status}`, { location: p1.location });
  }
  const totalAntes = totalDaPagina(p1.texto);
  let form = lerFormulario(p1.texto, 'ajustar_valor_passo');
  if (!form) throw erro(200, 'o formulário do passo 1 não veio na página', { trecho: p1.texto.slice(0, 300) });
  if (totalAntes == null) throw erro(200, 'não li o total atual no passo 1', { trecho: p1.texto.slice(0, 300) });
  definirCampo(form, 'type', String(tipo));
  if (alvo.pct != null) {
    definirCampo(form, 'report_pct', 'true');
    definirCampo(form, 'discount', alvo.pct >= 0 ? 'true' : 'false');
    definirCampo(form, 'pct', precoBR(Math.abs(alvo.pct)));
  } else {
    const v = alvo.valorFinal!;
    definirCampo(form, 'report_pct', 'false');
    definirCampo(form, 'final_price', precoBR(v));
    definirCampo(form, 'discount', v > totalAntes ? 'false' : 'true');
    definirCampo(form, 'pct', '');
  }

  const passos: PassoAjuste[] = [];
  let ultima: RespostaForm = p1;
  let concluiu = false;
  for (let passo = 2; passo <= 7 && form; passo++) {
    const nomes = form.campos.map(([k]) => k).filter((k) => k !== 'authenticity_token' && k !== 'utf8');
    let r = await postCampos(ctx, form.action, form.campos, `ajustarValor → ${form.action.split('/').pop()}`, { passo, botoes: form.botoes });
    passos.push({ passo, action: form.action, status: r.status, location: r.location, campos: nomes, botoes: form.botoes, titulo: tituloPasso(r.texto) });
    // segue redirecionamentos como o navegador
    for (let salto = 0; salto < 4 && (r.status === 301 || r.status === 302 || r.status === 303) && r.location; salto++) {
      if (r.location.includes('/login')) throw erro(r.status, 'sessão do Orçafascio expirou no meio do assistente', { passos });
      if (!r.location.includes('ajustar_valor')) { concluiu = true; break; }
      r = await getCru(ctx, r.location);
    }
    ultima = r;
    if (concluiu) break;
    if (r.status !== 200) throw erro(r.status, `o passo ${passo} respondeu ${r.status}`, { passos });
    const proximo = lerFormulario(r.texto, 'ajustar_valor');
    if (!proximo) { concluiu = true; break; } // saiu do assistente
    if (proximo.action === form.action) {
      throw erro(200, `o Orçafascio devolveu o mesmo passo (${alertaPagina(r.texto) ?? 'sem mensagem'})`, { passos });
    }
    form = proximo;
  }
  if (!concluiu) throw erro(ultima.status, 'o assistente não terminou em 6 passos', { passos });

  const depois = await getCru(ctx, `${base}/ajustar_valor_passo_1`);
  const totalDepois = depois.status === 200 ? totalDaPagina(depois.texto) : null;
  return { ...ultima, texto: ultima.texto.slice(0, 300), passos, total_antes: totalAntes, total_depois: totalDepois };
}

export interface VerificacaoBudget {
  ok: boolean;
  /** URL final (depois dos redirects) que abriu com 200 e contém o id. */
  url_final: string | null;
  passos: Array<{ url: string; status: number; location: string | null }>;
  motivo?: string;
}

/**
 * Confere que o orçamento abre de verdade, como o navegador do usuário
 * abriria: segue até 5 redirects, exige 200 no fim, rejeita /login e exige
 * que a página contenha o próprio budget_id. 3xx sozinho NÃO conta como OK
 * (era isso que deixava passar o link que dava 404).
 */
export async function verificarBudgetAbre(
  ctx: OpContext,
  budgetId: string,
  urls: string[] = [`/orc/orcamentos/${budgetId}`, `/v2023/orc/orcamentos/${budgetId}`],
): Promise<VerificacaoBudget> {
  const passos: VerificacaoBudget['passos'] = [];
  let ultimoMotivo = 'nenhuma URL respondeu';
  for (const inicial of urls) {
    let url = inicial.startsWith('http') ? inicial : `${BASE}${inicial}`;
    for (let salto = 0; salto < 5; salto++) {
      let resp: Response;
      try {
        resp = await fetch(url, {
          method: 'GET',
          headers: {
            Cookie: ctx.session.cookie_header,
            'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
            Accept: 'text/html,application/xhtml+xml',
          },
          redirect: 'manual',
        });
      } catch (e) {
        ultimoMotivo = `falha de rede: ${e instanceof Error ? e.message : String(e)}`;
        break;
      }
      const location = resp.headers.get('location');
      passos.push({ url, status: resp.status, location });
      if (resp.status >= 300 && resp.status < 400 && location) {
        await resp.body?.cancel();
        if (location.includes('/login')) { ultimoMotivo = 'redirecionou para o login'; break; }
        url = new URL(location, url).toString();
        continue;
      }
      const html = await resp.text();
      if (resp.status !== 200) { ultimoMotivo = `respondeu ${resp.status}`; break; }
      if (!html.includes(budgetId)) { ultimoMotivo = 'página abriu mas não é deste orçamento'; break; }
      return { ok: true, url_final: url, passos };
    }
  }
  return { ok: false, url_final: null, passos, motivo: ultimoMotivo };
}

export interface ItensBudget {
  /** null = não consegui ler (rede, sessão, formato). */
  ok: boolean;
  etapas: number;
  composicoes: number;
  /** Total com BDI que o próprio Orçafascio calculou. */
  total_com_bdi: number | null;
  motivo?: string;
}

/**
 * Lê a árvore de itens do orçamento pelo mesmo endpoint que a tela do
 * Orçafascio usa para montar a planilha (main.js → LoadBudget):
 * GET /orc/orcamentos/lista_de_itens?id={id}. Orçamento vazio vem com
 * "items": {}; os itens têm kind (phase|composition|…) e filhos em "items".
 * Conferido em 22/12/2026: VARZEA BRANCA TESTE e Simplício Mendes vazios
 * (675 bytes), orçamento cheio com 91 KB de árvore.
 *
 * Não usar get_report_data para isso: devolveu tipos de insumo para um
 * orçamento sem nenhum item.
 */
export async function lerItensBudget(ctx: OpContext, budgetId: string): Promise<ItensBudget> {
  try {
    const resp = await fetch(`${BASE}/orc/orcamentos/lista_de_itens?id=${encodeURIComponent(budgetId)}`, {
      method: 'GET',
      headers: {
        Cookie: ctx.session.cookie_header,
        'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
        Accept: 'application/json',
        'X-Requested-With': 'XMLHttpRequest',
      },
      redirect: 'manual',
    });
    const texto = await resp.text();
    if (resp.status !== 200) {
      return { ok: false, etapas: 0, composicoes: 0, total_com_bdi: null, motivo: `lista_de_itens respondeu ${resp.status}` };
    }
    type No = { kind?: string; items?: Record<string, No> };
    const json = JSON.parse(texto) as { items?: Record<string, No>; prices?: { price_plus_bdi?: string } };
    if (json.items == null || typeof json.items !== 'object') {
      return { ok: false, etapas: 0, composicoes: 0, total_com_bdi: null, motivo: 'resposta sem a árvore de itens' };
    }
    let etapas = 0;
    let composicoes = 0;
    const visitar = (nos: Record<string, No>) => {
      for (const no of Object.values(nos)) {
        if (no.kind === 'phase') etapas++;
        else if (no.kind === 'composition' || no.kind === 'resource') composicoes++;
        if (no.items && typeof no.items === 'object') visitar(no.items);
      }
    };
    visitar(json.items);
    const total = Number(json.prices?.price_plus_bdi);
    return { ok: true, etapas, composicoes, total_com_bdi: Number.isFinite(total) ? total : null };
  } catch (e) {
    return { ok: false, etapas: 0, composicoes: 0, total_com_bdi: null, motivo: e instanceof Error ? e.message.slice(0, 150) : String(e) };
  }
}

/** JSON cru do lista_de_itens (árvore de etapas e itens, com preços e MO por item). */
export async function lerListaDeItensJson(ctx: OpContext, budgetId: string): Promise<Record<string, unknown>> {
  const resp = await fetch(`${BASE}/orc/orcamentos/lista_de_itens?id=${encodeURIComponent(budgetId)}`, {
    method: 'GET',
    headers: {
      Cookie: ctx.session.cookie_header,
      'User-Agent': 'pavcon-licitacoes/0.1 (Edge Function)',
      Accept: 'application/json',
      'X-Requested-With': 'XMLHttpRequest',
    },
    redirect: 'manual',
  });
  const texto = await resp.text();
  if (resp.status !== 200) {
    throw new OrcafascioV2023Error(resp.status, `Não consegui ler os itens do orçamento ${budgetId} (respondeu ${resp.status}).`,
      { location: resp.headers.get('location') }, '/orc/orcamentos/lista_de_itens');
  }
  const json = JSON.parse(texto) as Record<string, unknown>;
  if (json.items == null || typeof json.items !== 'object') {
    throw new OrcafascioV2023Error(200, `O orçamento ${budgetId} veio sem a árvore de itens.`, null, '/orc/orcamentos/lista_de_itens');
  }
  return json;
}

/**
 * O POST de itens só enfileira o lote (o Orçafascio processa depois e avisa a
 * tela por websocket). Espera a contagem parar de mudar: retorna quando chega
 * em `esperadas` composições, quando duas leituras seguidas com itens dão o
 * mesmo número, ou no fim do prazo.
 */
export async function aguardarItensBudget(
  ctx: OpContext,
  budgetId: string,
  esperadas: number,
  prazoMs = 60_000,
): Promise<ItensBudget> {
  const inicio = Date.now();
  let anterior: ItensBudget | null = null;
  let atual: ItensBudget = { ok: false, etapas: 0, composicoes: 0, total_com_bdi: null, motivo: 'sem leitura' };
  while (Date.now() - inicio < prazoMs) {
    await new Promise((r) => setTimeout(r, 5000));
    atual = await lerItensBudget(ctx, budgetId);
    if (atual.ok && atual.composicoes >= esperadas) return atual;
    if (
      atual.ok && anterior?.ok && atual.composicoes > 0 &&
      atual.composicoes === anterior.composicoes && atual.etapas === anterior.etapas
    ) return atual;
    anterior = atual;
  }
  return atual;
}

/** Gera UUID v4 — usado pra preencher base_id de itens novos */
export function uuidv4(): string {
  return 'xxxxxxxx-xxxx-4xxx-yxxx-xxxxxxxxxxxx'.replace(/[xy]/g, (c) => {
    const r = (Math.random() * 16) | 0;
    return (c === 'x' ? r : (r & 0x3) | 0x8).toString(16);
  });
}

/** Mapeia fonte do edital pro `base` esperado pela API v2023.
 * IMPORTANTE: bancos não listados aqui caem em "OUTRA" no orçamento, e o
 * Orçafascio não resolve os códigos → preço R$ 0. Manter sincronizado com
 * ORCAFASCIO_BANKS em orcafascio-cadastrar-orcamento/index.ts. */
export function fonteToBase(fonte: string | null | undefined): string {
  if (!fonte) return 'OUTRA';
  const f = fonte.toUpperCase().trim();
  // Composição própria: no orçamento a base se chama "Emp" (exibida como
  // "Próprio"). É o valor que a tela do Orçafascio envia (search_items.js grava
  // data-base = base devolvida pelo autocompletar, que é "Emp"); com
  // banco=MYBASE a busca devolve vazio. Até set/2026 o servidor aceitava
  // "MYBASE"; desde então todo lote com MYBASE é descartado inteiro
  // (VARZEA BRANCA, "teste", Simplício, Jaguaribe — conferido em 22/12/2026).
  // Atenção: na API paga (REST /base/mybase) o nome continua MYBASE.
  if (f === 'PROPRIA') return 'Emp';
  // SICRO sem versão → SICRO3 (versão atual). SICRO antigo (sem 3) retorna
  // codes 500 silenciosos quando inexistente no SICRO3 atual.
  if (f === 'SICRO' || f === 'SICRO3') return 'SICRO3';
  if ([
    'SINAPI', 'SBC', 'SEINFRA', 'ORSE', 'FDE', 'SUDECAP', 'CPOS', 'SETOP',
    'EMBASA', 'EMOP', 'SCO', 'IOPES', 'AGESUL', 'SEDOP', 'DERPR', 'CAEMA',
    'CAERN', 'COMPESA', 'SIURB',
  ].includes(f)) return f;
  // AGETOP CIVIL / AGETOP RODOVIARIA mantém o sufixo
  if (f.startsWith('AGETOP')) return f;
  return 'OUTRA';
}

/**
 * Cria o OpContext (utilitário). Use isso depois de autenticar.
 *
 * Auto-recovery de sessão: a sessão cacheada no DB pode parecer válida (TTL
 * 4h) mas o Orçafascio expirou silenciosamente (AWSALB rotou pra outra
 * instance, logout em outro device, etc). Detectamos via 302→/login e
 * refazemos login forçando refresh. Sem isso, todo retry depois de pausa
 * longa gerava "CSRF token não encontrado".
 */
export async function createContext(
  admin: SupabaseClient,
  session: OrcafascioWebSession,
  credentialId: string,
  callerUserId: string,
  licitacaoId?: string | null,
  traceId?: string,
  /** Callback pra forçar refresh da sessão (passamos authenticateOrcafascioWeb
   * curried com forceRefresh:true desde o caller). Sem isso, fica sem o
   * caminho de recovery e devolve erro original. */
  refreshSession?: () => Promise<OrcafascioWebSession>,
): Promise<OpContext> {
  let csrfToken = await fetchCsrfToken(session);
  if (csrfToken == null && refreshSession) {
    console.warn('[orcafascio-web-v2023] sessão expirou — refazendo login');
    session = await refreshSession();
    csrfToken = await fetchCsrfToken(session);
  }
  if (csrfToken == null) {
    throw new OrcafascioV2023Error(
      502,
      'Sessão Orçafascio expirou e refresh falhou (CSRF token ainda ausente).',
      null,
    );
  }
  return { admin, session, credentialId, callerUserId, csrfToken, licitacaoId, traceId };
}
