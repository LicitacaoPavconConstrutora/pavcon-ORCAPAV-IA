// =============================================================================
// Consolidação dos blocos de páginas + conferência determinística
// =============================================================================
// Puro (sem Deno/Supabase): testado em tests/extracao-consolidar.test.mjs.
//
// Junta os itens de cada bloco na ordem das páginas, remove as repetições na
// virada de bloco, liga o detalhamento das composições próprias aos itens,
// normaliza fonte/classe/números e confere:
//   - soma dos serviços de cada grupo × total do grupo na planilha;
//   - soma geral × total geral do edital (quando a planilha traz);
//   - quantidade × PU com BDI × total de cada linha.
// Diferença relevante marca a extração como INCOMPLETA — nunca mais passa em
// silêncio um orçamento de R$ 40 mi extraído como R$ 21 mi.
// =============================================================================

import { normalizeClasse, normalizeFonte } from '../_shared/fonte.ts';

export interface BlocoResultado {
  pagina_inicio: number;
  pagina_fim: number;
  arquivo_ordem: number;
  cabecalho?: Record<string, unknown> | null;
  itens?: unknown[] | null;
  composicoes?: unknown[] | null;
}

export interface SubitemFinal {
  classe: string;
  codigo: string | null;
  fonte: string;
  descricao: string;
  unidade: string | null;
  coeficiente: number;
  preco_unitario: number | null;
}

export interface ItemFinal {
  item_codigo: string;
  item_nivel: number;
  item_pai_codigo: string | null;
  tipo_linha: 'grupo' | 'servico';
  codigo: string | null;
  fonte: string | null;
  descricao: string;
  unidade: string | null;
  quantidade: number | null;
  preco_unitario_sem_bdi: number | null;
  preco_unitario_com_bdi: number | null;
  preco_total: number | null;
  metadata: Record<string, unknown>;
  subitens: SubitemFinal[];
}

export interface DivergenciaGrupo {
  item_codigo: string;
  descricao: string;
  total_planilha: number;
  soma_itens: number;
  diferenca: number;
}

export interface Validacao {
  incompleta: boolean;
  motivos: string[];
  total_servicos: number;
  total_sem_bdi_servicos: number;
  total_edital_com_bdi: number | null;
  total_edital_sem_bdi: number | null;
  diferenca_total: number | null;
  grupos_divergentes: DivergenciaGrupo[];
  linhas_conta_divergente: Array<{ item_codigo: string; esperado: number; informado: number }>;
  servicos_sem_preco: string[];
  proprias_sem_detalhe: string[];
  composicoes_sem_item: string[];
  itens_duplicados_removidos: number;
}

export interface Consolidado {
  cabecalho: Record<string, unknown>;
  itens: ItemFinal[];
  validacao: Validacao;
  avisos: string[];
}

// ---------------------------------------------------------------------------
// Números: aceita 1234.56, "1234.56", "1.234,56", "R$ 1.234,56"
// ---------------------------------------------------------------------------
export function numero(v: unknown): number | null {
  if (v == null || v === '') return null;
  if (typeof v === 'number') return Number.isFinite(v) ? v : null;
  let s = String(v).replace(/R\$|\s/g, '');
  if (!s) return null;
  if (/,\d{1,6}$/.test(s)) s = s.replace(/\./g, '').replace(',', '.');
  else s = s.replace(/,/g, '');
  const n = Number(s);
  return Number.isFinite(n) ? n : null;
}

const texto = (v: unknown): string | null => {
  if (v == null) return null;
  const s = String(v).trim();
  return s ? s : null;
};

const chaveCodigo = (c: unknown) => String(c ?? '').toUpperCase().replace(/[\s./-]+/g, '');
const cents = (n: number) => Math.round(n * 100);

function nivelPorCodigo(codigo: string): number {
  return codigo.split('.').filter(Boolean).length || 1;
}
function paiPorCodigo(codigo: string): string | null {
  const i = codigo.lastIndexOf('.');
  return i > 0 ? codigo.slice(0, i) : null;
}

function mesclarCabecalho(blocos: BlocoResultado[]): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const b of blocos) {
    for (const [k, v] of Object.entries(b.cabecalho ?? {})) {
      if (v == null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
      if (k === 'bases_utilizadas' && Array.isArray(v)) {
        const atual = new Set((out[k] as string[] | undefined) ?? []);
        for (const x of v) atual.add(String(x).toUpperCase().trim());
        out[k] = [...atual];
        continue;
      }
      // Totais gerais: o último que aparece (fim da planilha) prevalece.
      if (k === 'valor_total_com_bdi' || k === 'valor_total_sem_bdi') {
        const n = numero(v);
        if (n != null && n > 0) out[k] = n;
        continue;
      }
      if (!(k in out)) {
        out[k] = ['bdi_percentual', 'leis_sociais_percentual'].includes(k) ? numero(v) : v;
      }
    }
  }
  return out;
}

interface Trecho {
  itens: ItemFinal[];
  comPreco: number;
  chaves: Set<string>;
  paginas: string;
}

/**
 * Divide os itens em trechos onde a numeração recomeça (um item_codigo que já
 * apareceu no trecho atual abre outro) e fica com a planilha de verdade:
 * - principal: o trecho com mais serviços com preço;
 * - outros trechos com preço entram só se forem conteúdo diferente — menos da
 *   metade dos serviços com a mesma descrição E quantidade da principal
 *   (lotes de obras diferentes repetem serviços, mas não as quantidades);
 * - trechos sem serviço com preço (quantitativos, cronograma) saem.
 * Exportada para teste.
 */
export function separarCopiasDaPlanilha(itens: ItemFinal[], avisos: string[]): ItemFinal[] {
  const trechos: Trecho[] = [];
  let atual: ItemFinal[] = [];
  const fechar = () => {
    if (atual.length === 0) return;
    const servicos = atual.filter((i) => i.tipo_linha === 'servico');
    const comPreco = servicos.filter((i) =>
      (i.preco_total != null && i.preco_total > 0) ||
      (i.quantidade != null && i.preco_unitario_com_bdi != null && i.preco_unitario_com_bdi > 0)).length;
    const chaves = new Set(servicos.map((i) =>
      `${(i.descricao ?? '').slice(0, 50).toUpperCase().replace(/\s+/g, ' ').trim()}|${i.quantidade ?? ''}`));
    const blocos = atual.map((i) => String(i.metadata.pagina_bloco ?? ''));
    const ini = blocos[0]?.split('-')[0] ?? '?';
    const fim = blocos[blocos.length - 1]?.split('-')[1] ?? '?';
    trechos.push({ itens: atual, comPreco, chaves, paginas: `${ini}–${fim}` });
  };
  // Numa planilha a numeração só cresce (1, 1.1, 1.1.1, 1.1.2, 1.2 …). Quando
  // volta para trás ou repete, começou outra cópia (ou outro lote). Códigos que
  // não são numéricos ("1,00", "96555_ADAP") não decidem nada.
  const chaveNum = (c: string): number[] | null =>
    /^\d+(\.\d+)*$/.test(c.trim()) ? c.trim().split('.').map(Number) : null;
  const menorOuIgual = (a: number[], b: number[]) => {
    for (let k = 0; k < Math.min(a.length, b.length); k++) {
      if (a[k] !== b[k]) return a[k] < b[k];
    }
    return a.length <= b.length;
  };
  let anterior: number[] | null = null;
  for (const it of itens) {
    const k = chaveNum(it.item_codigo);
    if (k && anterior && menorOuIgual(k, anterior)) {
      fechar();
      atual = [];
    }
    atual.push(it);
    if (k) anterior = k;
  }
  fechar();
  if (trechos.length <= 1) return itens;

  const principal = trechos.reduce((a, b) => (b.comPreco > a.comPreco ? b : a));
  if (principal.comPreco === 0) return itens; // planilha sem preço nenhum: não há o que escolher

  const ficam = new Set<Trecho>([principal]);
  const descartes: string[] = [];
  for (const t of trechos) {
    if (t === principal) continue;
    if (t.comPreco === 0) {
      descartes.push(`páginas ${t.paginas} (${t.itens.length} linhas, sem preço — quantitativos ou cronograma)`);
      continue;
    }
    let iguais = 0;
    for (const k of t.chaves) if (principal.chaves.has(k)) iguais++;
    if (t.chaves.size > 0 && iguais / t.chaves.size >= 0.5) {
      descartes.push(`páginas ${t.paginas} (${t.itens.length} linhas, cópia da planilha com os mesmos serviços e quantidades)`);
      continue;
    }
    ficam.add(t);
  }
  if (descartes.length > 0) {
    avisos.push(
      `O PDF traz a planilha mais de uma vez. Usada a das páginas ${principal.paginas}` +
        (ficam.size > 1 ? ` (e ${ficam.size - 1} outro(s) trecho(s) com conteúdo diferente)` : '') +
        `; ignoradas: ${descartes.join('; ')}.`,
    );
  }
  return abrirSubOrcamentos(trechos.filter((t) => ficam.has(t)), avisos);
}

/**
 * Orçamento com RESUMO + sub-orçamentos detalhados (TESTE BATALHA, 23/12/2026):
 * o resumo tem "3.0 CONSTRUÇÃO DE QUADRA ESPORTIVA — 1 UN — R$ 455.773,53",
 * e mais adiante vem a planilha da quadra, com numeração própria (1.0 a 10.0),
 * somando exatamente R$ 455.773,53; dentro dela, "9.4 Construção de
 * arquibancada — 2 UN × R$ 35.850,92", detalhada em outras páginas. Somar tudo
 * contava cada valor duas vezes.
 *
 * Uma linha de serviço SEM código de composição cujo preço unitário é igual à
 * soma de um trecho que vem depois dela é o cabeçalho desse sub-orçamento: vira
 * grupo, e o trecho entra embaixo dela com a numeração encaixada (1.0 → 3.1,
 * 1.1 → 3.1.1) e as quantidades multiplicadas pela quantidade da linha.
 */
/**
 * Linha que remete a outra planilha em vez de ter composição: sem código, ou com
 * "Planilha em Anexo", "Planilha anexa", "Ver anexo"… no lugar do código (o
 * Batalha escreve assim). "COMPOSIÇÃO 01", "C1151_ADAP" e códigos de base têm
 * número e não entram.
 */
export function semComposicao(it: { codigo: string | null }): boolean {
  const c = (it.codigo ?? '').trim();
  return !c || !/\d/.test(c) || /PLANILHA|ANEX[OA]/i.test(c);
}

function abrirSubOrcamentos(trechos: Trecho[], avisos: string[]): ItemFinal[] {
  if (trechos.length <= 1) return trechos.flatMap((t) => t.itens);
  const totalItem = (i: ItemFinal) =>
    i.preco_total ?? (i.quantidade != null && i.preco_unitario_com_bdi != null ? i.quantidade * i.preco_unitario_com_bdi : 0);
  const somas = trechos.map((t) =>
    t.itens.filter((i) => i.tipo_linha === 'servico').reduce((s, i) => s + cents(totalItem(i)), 0));

  const expansao = new Map<ItemFinal, { trecho: Trecho; mult: number }>();
  const expandidos = new Set<Trecho>();
  for (let ti = 1; ti < trechos.length; ti++) {
    const soma = somas[ti];
    if (soma <= 0) continue;
    const tolerancia = Math.max(100, Math.round(soma * 0.005));
    achou: for (let oi = 0; oi < ti; oi++) {
      for (const it of trechos[oi].itens) {
        if (it.tipo_linha !== 'servico' || !semComposicao(it) || expansao.has(it)) continue;
        const q = it.quantidade != null && it.quantidade > 0 ? it.quantidade : 1;
        const unit = it.preco_unitario_com_bdi ?? (it.preco_total != null ? it.preco_total / q : null);
        if (unit == null) continue;
        if (Math.abs(cents(unit) - soma) <= tolerancia) {
          expansao.set(it, { trecho: trechos[ti], mult: q });
          expandidos.add(trechos[ti]);
          break achou;
        }
      }
    }
  }
  if (expansao.size === 0) return trechos.flatMap((t) => t.itens);

  // "1.0" (etapa escrita com .0) é a etapa 1: as linhas dela são 1.1, 1.2…
  const normalizar = (c: string) => c.replace(/^(\d+)\.0$/, '$1');
  const out: ItemFinal[] = [];
  const emitir = (t: Trecho, prefixo: string | null, mult: number) => {
    for (const it of t.itens) {
      const original = it.item_codigo;
      const codigo = prefixo ? `${prefixo}.${normalizar(original)}` : normalizar(original);
      if (codigo !== original) it.metadata.item_codigo_original = original;
      it.item_codigo = codigo;
      it.item_nivel = nivelPorCodigo(codigo);
      it.item_pai_codigo = paiPorCodigo(codigo);
      if (mult !== 1) {
        if (it.quantidade != null) it.quantidade = Math.round(it.quantidade * mult * 1e6) / 1e6;
        if (it.preco_total != null) it.preco_total = Math.round(it.preco_total * mult * 100) / 100;
        it.metadata.multiplicado_por = mult;
      }
      const exp = expansao.get(it);
      out.push(it);
      if (exp) {
        it.tipo_linha = 'grupo';
        if (it.codigo) it.metadata.codigo_original = it.codigo;
        it.codigo = null;
        it.fonte = null;
        it.metadata.sub_orcamento = `páginas ${exp.trecho.paginas} (× ${exp.mult})`;
        avisos.push(
          `Item ${codigo} "${(it.descricao ?? '').slice(0, 60)}" detalhado pelo sub-orçamento das páginas ` +
            `${exp.trecho.paginas}` + (exp.mult !== 1 ? `, com as quantidades multiplicadas por ${exp.mult}` : '') + '.',
        );
        emitir(exp.trecho, codigo, mult * exp.mult);
      }
    }
  };
  for (const t of trechos) if (!expandidos.has(t)) emitir(t, null, 1);
  return out;
}

export function consolidarBlocos(blocosEntrada: BlocoResultado[]): Consolidado {
  const blocos = [...blocosEntrada].sort((a, b) =>
    a.arquivo_ordem - b.arquivo_ordem || a.pagina_inicio - b.pagina_inicio);
  const avisos: string[] = [];
  const cabecalho = mesclarCabecalho(blocos);

  // ---- Composições próprias (detalhamento) por código ----------------------
  const composicoes = new Map<string, { codigo: string; itens: SubitemFinal[]; preco_unitario: number | null }>();
  for (const b of blocos) {
    for (const raw of b.composicoes ?? []) {
      const c = raw as Record<string, unknown>;
      const codigo = texto(c.codigo);
      if (!codigo) continue;
      const subs: SubitemFinal[] = [];
      for (const sraw of (Array.isArray(c.itens) ? c.itens : [])) {
        const s = sraw as Record<string, unknown>;
        const coef = numero(s.coeficiente);
        const desc = texto(s.descricao);
        if (coef == null || !desc) continue;
        subs.push({
          classe: normalizeClasse(s.classe),
          codigo: texto(s.codigo),
          fonte: normalizeFonte(s.fonte).fonte ?? 'OUTRA',
          descricao: desc,
          unidade: texto(s.unidade)?.toUpperCase() ?? null,
          coeficiente: coef,
          preco_unitario: numero(s.preco_unitario),
        });
      }
      const k = chaveCodigo(codigo);
      const existente = composicoes.get(k);
      // A mesma CPU pode quebrar entre dois blocos: junta os subitens.
      if (existente) existente.itens.push(...subs);
      else composicoes.set(k, { codigo, itens: subs, preco_unitario: numero(c.preco_unitario) });
    }
  }

  // ---- Itens na ordem das páginas, sem repetição na virada de bloco --------
  const itens: ItemFinal[] = [];
  let duplicadosRemovidos = 0;
  const assinatura = (i: ItemFinal) =>
    [i.item_codigo, (i.descricao ?? '').slice(0, 60).toUpperCase(), i.quantidade ?? '', i.preco_total ?? ''].join('|');
  for (const b of blocos) {
    const recentes = new Set(itens.slice(-15).map(assinatura));
    for (const raw of b.itens ?? []) {
      const r = raw as Record<string, unknown>;
      const codigoItem = texto(r.item_codigo);
      const descricao = texto(r.descricao);
      if (!codigoItem && !descricao) continue;
      const item_codigo = codigoItem ?? `SEM_CODIGO_${itens.length + 1}`;
      const f = normalizeFonte(r.fonte);
      const quantidade = numero(r.quantidade);
      const puCom = numero(r.preco_unitario_com_bdi);
      let tipo: 'grupo' | 'servico' = r.tipo === 'grupo' ? 'grupo' : 'servico';
      if (r.tipo !== 'grupo' && r.tipo !== 'servico') tipo = quantidade == null && puCom == null ? 'grupo' : 'servico';
      const metadata: Record<string, unknown> = { pagina_bloco: `${b.pagina_inicio}-${b.pagina_fim}` };
      if (f.original) metadata.fonte_original = f.original;
      if (!codigoItem) metadata.sem_codigo = true;
      const nivelInformado = numero(r.nivel);
      const item: ItemFinal = {
        item_codigo,
        item_nivel: nivelInformado != null && nivelInformado >= 1 ? Math.trunc(nivelInformado) : nivelPorCodigo(item_codigo),
        item_pai_codigo: texto(r.pai) ?? paiPorCodigo(item_codigo),
        tipo_linha: tipo,
        codigo: texto(r.codigo),
        fonte: f.fonte,
        descricao: descricao ?? `(descrição não extraída — item ${item_codigo})`,
        unidade: texto(r.unidade)?.toUpperCase() ?? null,
        quantidade,
        preco_unitario_sem_bdi: numero(r.preco_unitario_sem_bdi),
        preco_unitario_com_bdi: puCom,
        preco_total: numero(r.preco_total),
        metadata,
        subitens: [],
      };
      if (recentes.has(assinatura(item))) {
        duplicadosRemovidos++;
        continue;
      }
      itens.push(item);
    }
  }
  if (duplicadosRemovidos > 0) {
    avisos.push(`${duplicadosRemovidos} linha(s) repetida(s) na virada de página foram removidas.`);
  }

  // ---- Cópias da planilha no mesmo PDF -------------------------------------
  // Editais costumam trazer a planilha mais de uma vez: sem preços
  // (quantitativos), com preços, sem BDI, cronograma (só grupos). VARZEA
  // BRANCA (22/12/2026): páginas 91–102 sem preço, 103–114 com preço
  // (R$ 763.434,13 = total do grupo 1), 115–120 só grupos, 265–282 sem BDI —
  // somadas davam R$ 1,78 mi. Cada cópia recomeça a numeração; fica a que tem
  // mais serviços com preço, e as outras só se forem conteúdo diferente
  // (lote distinto: descrição+quantidade não se repetem).
  const selecionados = [...separarCopiasDaPlanilha(itens, avisos)];
  itens.length = 0;
  itens.push(...selecionados);
  const remetem = itens.filter((i) => i.tipo_linha === 'servico' && i.codigo && semComposicao(i));
  if (remetem.length > 0) {
    avisos.push(
      `${remetem.length} serviço(s) remetem a planilha anexa que não foi encontrada no PDF extraído ` +
        `(${remetem.slice(0, 5).map((i) => `${i.item_codigo} "${(i.descricao ?? '').slice(0, 40)}"`).join('; ')}): ` +
        'entram como valor fechado, sem composição — lançar à mão no Orçafascio ou anexar o PDF do detalhamento.',
    );
  }

  // ---- Fonte não escrita na linha -------------------------------------------
  // Muitas planilhas não têm coluna de fonte (a base vem no cabeçalho). Código
  // numérico de 4 a 6 dígitos num edital com SINAPI é SINAPI. Precisa vir ANTES
  // de ligar as composições próprias: o anexo de composições analíticas também
  // detalha composições do SINAPI, e "tem detalhamento" não quer dizer "própria".
  const bases = Array.isArray(cabecalho.bases_utilizadas)
    ? (cabecalho.bases_utilizadas as unknown[]).map((b) => String(b).toUpperCase())
    : [];
  if (bases.length === 0 || bases.some((b) => b.startsWith('SINAPI'))) {
    let inferidos = 0;
    for (const it of itens) {
      if (it.tipo_linha === 'servico' && it.fonte == null && it.codigo && /^\d{4,6}$/.test(it.codigo.trim())) {
        it.fonte = 'SINAPI';
        it.metadata.fonte_inferida = 'SINAPI (código numérico; a planilha não traz a fonte na linha)';
        inferidos++;
      }
    }
    if (inferidos > 0) avisos.push(`${inferidos} serviço(s) sem fonte na linha tratados como SINAPI pelo código numérico.`);
  }

  // ---- item_codigo único (numeração que reinicia por etapa) ----------------
  const vistos = new Map<string, number>();
  for (const it of itens) {
    const n = (vistos.get(it.item_codigo) ?? 0) + 1;
    vistos.set(it.item_codigo, n);
    if (n > 1) {
      it.metadata.item_codigo_original = it.item_codigo;
      it.item_codigo = `${it.item_codigo}#${n}`;
    }
  }

  // ---- Liga composições próprias aos itens ---------------------------------
  const usadas = new Set<string>();
  const propriasSemDetalhe: string[] = [];
  for (const it of itens) {
    if (it.tipo_linha !== 'servico' || !it.codigo) continue;
    const comp = composicoes.get(chaveCodigo(it.codigo));
    if (comp && (it.fonte === 'PROPRIA' || it.fonte == null || it.fonte === 'OUTRA')) {
      if (it.fonte !== 'PROPRIA') {
        it.metadata.fonte_inferida = 'PROPRIA (código com detalhamento de composição própria no edital)';
        it.fonte = 'PROPRIA';
      }
      it.subitens = comp.itens;
      usadas.add(chaveCodigo(it.codigo));
    }
    if (it.fonte === 'PROPRIA' && it.subitens.length === 0) propriasSemDetalhe.push(it.item_codigo);
  }
  const composicoesSemItem = [...composicoes.values()]
    .filter((c) => !usadas.has(chaveCodigo(c.codigo)))
    .map((c) => c.codigo);

  // ---- Conferência ---------------------------------------------------------
  const motivos: string[] = [];
  const servicos = itens.filter((i) => i.tipo_linha === 'servico');
  const totalLinha = (i: ItemFinal) =>
    i.preco_total ?? (i.quantidade != null && i.preco_unitario_com_bdi != null
      ? i.quantidade * i.preco_unitario_com_bdi : 0);
  const totalServicosCents = servicos.reduce((s, i) => s + cents(totalLinha(i)), 0);
  const totalSemBdiCents = servicos.reduce(
    (s, i) => s + (i.quantidade != null && i.preco_unitario_sem_bdi != null
      ? cents(i.quantidade * i.preco_unitario_sem_bdi) : 0), 0);

  // Grupos: descendentes = itens seguintes até o próximo de nível ≤ do grupo.
  const gruposDivergentes: DivergenciaGrupo[] = [];
  for (let g = 0; g < itens.length; g++) {
    const grupo = itens[g];
    if (grupo.tipo_linha !== 'grupo' || grupo.preco_total == null || grupo.preco_total <= 0) continue;
    let soma = 0;
    let temFilho = false;
    for (let j = g + 1; j < itens.length; j++) {
      if (itens[j].item_nivel <= grupo.item_nivel) break;
      if (itens[j].tipo_linha === 'servico') {
        soma += cents(totalLinha(itens[j]));
        temFilho = true;
      }
    }
    if (!temFilho) continue;
    const dif = cents(grupo.preco_total) - soma;
    const tolerancia = Math.max(100, Math.round(cents(grupo.preco_total) * 0.001));
    if (Math.abs(dif) > tolerancia) {
      gruposDivergentes.push({
        item_codigo: grupo.item_codigo,
        descricao: grupo.descricao,
        total_planilha: grupo.preco_total,
        soma_itens: soma / 100,
        diferenca: dif / 100,
      });
    }
  }
  if (gruposDivergentes.length > 0) {
    const faltando = gruposDivergentes.filter((g) => g.diferenca > 0).reduce((s, g) => s + g.diferenca, 0);
    motivos.push(
      `${gruposDivergentes.length} grupo(s) com soma dos itens diferente do total da planilha` +
      (faltando > 0 ? ` (faltam R$ ${faltando.toFixed(2)} nos grupos com itens a menos)` : '') + '.',
    );
  }

  const totalEdital = numero(cabecalho.valor_total_com_bdi);
  let diferencaTotal: number | null = null;
  if (totalEdital != null && totalEdital > 0) {
    diferencaTotal = (cents(totalEdital) - totalServicosCents) / 100;
    if (Math.abs(diferencaTotal) > Math.max(1, totalEdital * 0.005)) {
      motivos.push(
        `Soma dos itens (R$ ${(totalServicosCents / 100).toFixed(2)}) difere do total geral do edital ` +
        `(R$ ${totalEdital.toFixed(2)}) em R$ ${diferencaTotal.toFixed(2)}.`,
      );
    }
  }

  const linhasDivergentes: Validacao['linhas_conta_divergente'] = [];
  const servicosSemPreco: string[] = [];
  for (const i of servicos) {
    if (i.preco_total == null && (i.quantidade == null || i.preco_unitario_com_bdi == null)) {
      servicosSemPreco.push(i.item_codigo);
      continue;
    }
    if (i.preco_total != null && i.quantidade != null && i.preco_unitario_com_bdi != null) {
      const esperado = i.quantidade * i.preco_unitario_com_bdi;
      if (Math.abs(cents(esperado) - cents(i.preco_total)) > Math.max(2, Math.round(cents(i.preco_total) * 0.001))) {
        linhasDivergentes.push({ item_codigo: i.item_codigo, esperado: Math.round(esperado * 100) / 100, informado: i.preco_total });
      }
    }
  }
  if (servicosSemPreco.length > 0) {
    motivos.push(`${servicosSemPreco.length} serviço(s) sem preço (ex.: ${servicosSemPreco.slice(0, 5).join(', ')}).`);
  }
  if (servicos.length === 0) motivos.push('Nenhuma linha de serviço extraída.');

  if (linhasDivergentes.length > 0) {
    avisos.push(`${linhasDivergentes.length} linha(s) em que quantidade × PU com BDI não bate com o total da linha (leitura de número a conferir).`);
  }
  if (propriasSemDetalhe.length > 0) {
    avisos.push(`${propriasSemDetalhe.length} composição(ões) própria(s) sem detalhamento no PDF extraído.`);
  }
  if (composicoesSemItem.length > 0) {
    avisos.push(`${composicoesSemItem.length} composição(ões) própria(s) detalhada(s) sem item correspondente na planilha (${composicoesSemItem.slice(0, 5).join(', ')}).`);
  }

  return {
    cabecalho,
    itens,
    avisos,
    validacao: {
      incompleta: motivos.length > 0,
      motivos,
      total_servicos: totalServicosCents / 100,
      total_sem_bdi_servicos: totalSemBdiCents / 100,
      total_edital_com_bdi: totalEdital,
      total_edital_sem_bdi: numero(cabecalho.valor_total_sem_bdi),
      diferenca_total: diferencaTotal,
      grupos_divergentes: gruposDivergentes,
      linhas_conta_divergente: linhasDivergentes.slice(0, 50),
      servicos_sem_preco: servicosSemPreco,
      proprias_sem_detalhe: propriasSemDetalhe,
      composicoes_sem_item: composicoesSemItem,
      itens_duplicados_removidos: duplicadosRemovidos,
    },
  };
}

// ---------------------------------------------------------------------------
// Parse tolerante da resposta do LLM
// ---------------------------------------------------------------------------
/** Remove cercas ```json, inclusive quando a resposta foi cortada antes da cerca final. */
export function stripCodeFences(s: string): string {
  const m = s.match(/```(?:json)?\s*([\s\S]*?)(?:```|$)/);
  if (m && s.trimStart().startsWith('```')) return m[1].trim();
  return s.trim();
}
