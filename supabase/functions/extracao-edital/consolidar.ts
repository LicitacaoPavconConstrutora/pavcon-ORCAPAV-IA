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
  /** soma dos serviços, em centavos */
  soma: number;
  chaves: Set<string>;
  paginas: string;
}

const totalLinha = (i: ItemFinal) =>
  i.preco_total ?? (i.quantidade != null && i.preco_unitario_com_bdi != null ? i.quantidade * i.preco_unitario_com_bdi : 0);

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

/** "1.0" (etapa escrita com .0) é a etapa 1: as linhas dela são 1.1, 1.2… */
const semPontoZero = (c: string) => c.replace(/^(\d+)\.0$/, '$1');

/**
 * Corta a lista onde a numeração volta para trás ou se repete: numa planilha
 * ela só cresce (1, 1.1, 1.1.1, 1.2 …). Cada trecho é uma planilha inteira —
 * a de verdade, uma cópia (quantitativos, cronograma, sem BDI), um
 * sub-orçamento detalhado ou outro lote.
 */
function cortarTrechos(itens: ItemFinal[]): Trecho[] {
  const trechos: Trecho[] = [];
  let atual: ItemFinal[] = [];
  const fechar = () => {
    if (atual.length === 0) return;
    const servicos = atual.filter((i) => i.tipo_linha === 'servico');
    const comPreco = servicos.filter((i) => totalLinha(i) > 0).length;
    const soma = servicos.reduce((s, i) => s + cents(totalLinha(i)), 0);
    const chaves = new Set(servicos.map((i) =>
      `${(i.descricao ?? '').slice(0, 50).toUpperCase().replace(/\s+/g, ' ').trim()}|${i.quantidade ?? ''}`));
    const blocos = atual.map((i) => String(i.metadata.pagina_bloco ?? ''));
    const ini = blocos[0]?.split('-')[0] ?? '?';
    const fim = blocos[blocos.length - 1]?.split('-')[1] ?? '?';
    trechos.push({ itens: atual, comPreco, soma, chaves, paginas: `${ini}–${fim}` });
  };
  const chaveNum = (c: string): number[] | null => {
    const s = semPontoZero(c.trim());
    return /^\d+(\.\d+)*$/.test(s) ? s.split('.').map(Number) : null;
  };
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
  return trechos;
}

const sobreposicao = (a: Trecho, b: Trecho) => {
  const [menor, maior] = a.chaves.size <= b.chaves.size ? [a, b] : [b, a];
  if (menor.chaves.size === 0) return 0;
  let iguais = 0;
  for (const k of menor.chaves) if (maior.chaves.has(k)) iguais++;
  return iguais / menor.chaves.size;
};

interface Montagem {
  itens: ItemFinal[];
  total: number; // centavos
  avisos: string[];
}

/**
 * Monta o orçamento a partir dos trechos escolhidos (na ordem do PDF), sem
 * mexer nos originais:
 * - sub-orçamento: linha de serviço sem composição (sem código ou "Planilha em
 *   Anexo") cujo preço unitário é a soma de um trecho posterior vira grupo, e o
 *   trecho entra embaixo dela com a numeração encaixada e as quantidades
 *   multiplicadas pela quantidade da linha (Batalha: quadra × 1, arquibancada × 2);
 * - o que sobra com numeração própria são lotes: cada um vira uma etapa
 *   "LOTE n" e a numeração dele fica embaixo (1 → 2.1), para continuar única.
 */
function montar(trechos: Trecho[]): Montagem {
  const avisos: string[] = [];
  // comBdi: a linha do resumo casou pelo PU com BDI (ou pelo total, que é com
  // BDI); então a planilha detalhada está na mesma base.
  const expansao = new Map<ItemFinal, { trecho: Trecho; mult: number; comBdi: boolean }>();
  const expandidos = new Set<Trecho>();
  const donoDe = new Map<Trecho, Trecho>(); // trecho expandido → trecho da linha que o abre
  const ancestral = (t: Trecho, alvo: Trecho): boolean => {
    for (let x: Trecho | undefined = t; x; x = donoDe.get(x)) if (x === alvo) return true;
    return false;
  };
  // Pares (linha do resumo → planilha cuja soma é o preço unitário da linha),
  // do encaixe mais exato para o menos: duas planilhas com somas quase iguais
  // (R$ 12.205.117,69 e R$ 12.205.341,47) não trocam de lugar.
  const pares: { it: ItemFinal; oi: number; ti: number; q: number; dif: number; comBdi: boolean }[] = [];
  trechos.forEach((alvo, ti) => {
    if (alvo.soma <= 0) return;
    const tolerancia = Math.max(100, Math.round(alvo.soma * 0.0001));
    trechos.forEach((dono, oi) => {
      if (oi === ti) return;
      for (const it of dono.itens) {
        if (it.tipo_linha !== 'servico' || !semComposicao(it)) continue;
        const q = it.quantidade != null && it.quantidade > 0 ? it.quantidade : 1;
        const unit = it.preco_unitario_com_bdi ?? it.preco_unitario_sem_bdi ?? (it.preco_total != null ? it.preco_total / q : null);
        if (unit == null) continue;
        const dif = Math.abs(cents(unit) - alvo.soma);
        if (dif <= tolerancia) pares.push({ it, oi, ti, q, dif, comBdi: it.preco_unitario_com_bdi != null || it.preco_unitario_sem_bdi == null });
      }
    });
  });
  pares.sort((x, y) => x.dif - y.dif || trechos[y.ti].soma - trechos[x.ti].soma);
  for (const p of pares) {
    if (expansao.has(p.it) || expandidos.has(trechos[p.ti]) || ancestral(trechos[p.oi], trechos[p.ti])) continue;
    expansao.set(p.it, { trecho: trechos[p.ti], mult: p.q, comBdi: p.comBdi });
    expandidos.add(trechos[p.ti]);
    donoDe.set(trechos[p.ti], trechos[p.oi]);
  }

  const out: ItemFinal[] = [];
  let total = 0;
  const emitir = (t: Trecho, prefixo: string | null, mult: number, comBdi = false) => {
    for (const orig of t.itens) {
      const it: ItemFinal = { ...orig, metadata: { ...orig.metadata } };
      // Sub-orçamento ligado a uma linha com BDI: preço rotulado "sem BDI" é o
      // mesmo número na base com BDI (TESTE BATALHA: arquibancada a 117,02 =
      // escavação da quadra com BDI; somando, 35.850,92 = PU com BDI do resumo).
      if (comBdi && it.tipo_linha === 'servico' && it.preco_unitario_com_bdi == null && it.preco_unitario_sem_bdi != null) {
        it.preco_unitario_com_bdi = it.preco_unitario_sem_bdi;
        it.preco_unitario_sem_bdi = null;
        it.metadata.preco_reclassificado = 'com BDI — a soma da planilha detalhada é o PU com BDI da linha do resumo';
      }
      const original = orig.metadata.item_codigo_original as string | undefined ?? orig.item_codigo;
      const base = semPontoZero(orig.item_codigo);
      const codigo = prefixo ? `${prefixo}.${base}` : base;
      if (codigo !== orig.item_codigo) it.metadata.item_codigo_original = original;
      it.item_codigo = codigo;
      it.item_nivel = nivelPorCodigo(codigo);
      it.item_pai_codigo = paiPorCodigo(codigo);
      if (mult !== 1) {
        if (it.quantidade != null) it.quantidade = Math.round(it.quantidade * mult * 1e6) / 1e6;
        if (it.preco_total != null) it.preco_total = Math.round(it.preco_total * mult * 100) / 100;
        it.metadata.multiplicado_por = mult;
      }
      const exp = expansao.get(orig);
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
        emitir(exp.trecho, codigo, mult * exp.mult, exp.comBdi || comBdi);
      } else if (it.tipo_linha === 'servico') {
        total += cents(totalLinha(it));
      }
    }
  };
  const raizes = trechos.filter((t) => !expandidos.has(t));
  if (raizes.length <= 1) {
    for (const t of raizes) emitir(t, null, 1);
  } else {
    raizes.forEach((t, n) => {
      const lote = String(n + 1);
      out.push({
        item_codigo: lote, item_nivel: 1, item_pai_codigo: null, tipo_linha: 'grupo', codigo: null, fonte: null,
        descricao: `LOTE ${lote} (páginas ${t.paginas})`, unidade: null, quantidade: null,
        preco_unitario_sem_bdi: null, preco_unitario_com_bdi: null, preco_total: null,
        metadata: { lote_gerado: true, pagina_bloco: t.itens[0]?.metadata.pagina_bloco }, subitens: [],
      });
      emitir(t, lote, 1);
    });
    avisos.push(
      `O PDF tem ${raizes.length} planilhas com numeração própria e conteúdo diferente (lotes); cada uma virou ` +
        `uma etapa "LOTE n" para a numeração continuar única.`,
    );
  }
  return { itens: out, total, avisos };
}

/**
 * Escolhe, entre os trechos do PDF, os que formam o orçamento:
 * 1. trechos sem nenhum serviço com preço saem (quantitativos, cronograma);
 * 2. cópias — trechos com a mesma descrição+quantidade em metade ou mais dos
 *    serviços — ficam só uma vez, a de maior valor (com BDI ganha da sem BDI);
 * 3. o resto é montado (sub-orçamentos e lotes, ver montar).
 * O TOTAL DO EDITAL É O JUIZ: se a montagem não fecha com ele, testa as outras
 * combinações de trechos com preço (até 2¹² = 4096) e fica com a que fecha —
 * se houver uma só que feche com mais serviços.
 * Exportada para teste.
 */
export function separarCopiasDaPlanilha(itens: ItemFinal[], avisos: string[], totalEdital?: number | null): ItemFinal[] {
  const trechos = cortarTrechos(itens);
  if (trechos.length === 0) return itens;
  const comPreco = trechos.filter((t) => t.comPreco > 0);
  if (comPreco.length === 0) return montar(trechos).itens; // planilha sem preço: só normaliza a numeração

  const descartes: string[] = [];
  for (const t of trechos) {
    if (t.comPreco === 0) descartes.push(`páginas ${t.paginas} (${t.itens.length} linhas sem preço — quantitativos ou cronograma)`);
  }

  // Página de RESUMO POR ETAPA (ou cronograma com valores): as linhas são os
  // subtotais das etapas de outra planilha, sem código de composição. Uma linha
  // cujo preço é a soma de uma planilha INTEIRA é outra coisa — cabeçalho de
  // sub-orçamento — e fica.
  const somasTrecho = new Set(trechos.map((t) => t.soma).filter((v) => v > 0));
  const perto = (v: number, set: Iterable<number>) => {
    for (const x of set) if (Math.abs(x - v) <= Math.max(2, Math.round(x * 0.0005))) return true;
    return false;
  };
  const etapasDe = (t: Trecho) => {
    const tot = new Set<number>();
    const porEtapa = new Map<string, number>();
    for (const i of t.itens) {
      if (i.tipo_linha === 'grupo' && i.preco_total != null && i.preco_total > 0) tot.add(cents(i.preco_total));
      if (i.tipo_linha === 'servico') {
        const e = semPontoZero(i.item_codigo).split('.')[0];
        porEtapa.set(e, (porEtapa.get(e) ?? 0) + cents(totalLinha(i)));
      }
    }
    for (const v of porEtapa.values()) if (v > 0) tot.add(v);
    return tot;
  };
  const desc = (d: string | null) => (d ?? '').toUpperCase().replace(/[^A-Z0-9À-Ú]+/g, ' ').trim().slice(0, 40);
  const resumos = new Set<Trecho>();
  for (const t of comPreco) {
    const precos = t.itens.filter((i) => i.tipo_linha === 'servico' && totalLinha(i) > 0);
    const outras = new Set<number>();
    const titulos = new Map<string, number[]>(); // título de grupo de outra planilha → totais
    for (const o of trechos) {
      if (o === t) continue;
      for (const v of etapasDe(o)) outras.add(v);
      for (const g of o.itens) {
        if (g.tipo_linha !== 'grupo' || g.preco_total == null) continue;
        const k = desc(g.descricao);
        titulos.set(k, [...(titulos.get(k) ?? []), cents(g.preco_total)]);
      }
    }
    const espelho = precos.filter((i) => {
      if (!semComposicao(i)) return false;
      // Mesmo título E mesmo valor de uma etapa de outra planilha: é o resumo dela.
      if (perto(cents(totalLinha(i)), titulos.get(desc(i.descricao)) ?? [])) return true;
      const q = i.quantidade != null && i.quantidade > 0 ? i.quantidade : 1;
      const unit = cents(i.preco_unitario_com_bdi ?? i.preco_unitario_sem_bdi ?? totalLinha(i) / q);
      if (perto(unit, [...somasTrecho].filter((v) => v !== t.soma))) return false; // remete a sub-orçamento
      return perto(cents(totalLinha(i)), outras);
    });
    if (precos.length >= 2 && espelho.length >= 0.8 * precos.length) {
      resumos.add(t);
      descartes.push(`páginas ${t.paginas} (${precos.length} linhas com os subtotais das etapas — resumo ou cronograma)`);
    }
  }

  const ficam: Trecho[] = [];
  for (const t of [...comPreco].sort((a, b) => b.soma - a.soma)) {
    if (resumos.has(t)) continue;
    const original = ficam.find((k) => sobreposicao(t, k) >= 0.5);
    if (original) {
      descartes.push(`páginas ${t.paginas} (cópia das páginas ${original.paginas} com os mesmos serviços e quantidades${t.soma < original.soma ? ', valor menor — sem BDI' : ''})`);
      continue;
    }
    ficam.push(t);
  }
  const naOrdem = (lista: Trecho[]) => trechos.filter((t) => lista.includes(t));
  let escolhidos = naOrdem(ficam);
  let m = montar(escolhidos);

  const alvo = totalEdital != null && totalEdital > 0 ? cents(totalEdital) : null;
  const fecha = (total: number) => alvo != null && Math.abs(total - alvo) <= Math.max(100, Math.round(alvo * 0.005));
  // Encaixe exato (até R$ 1 ou 0,01%) vale mais que encaixe na margem de 0,5%:
  // senão uma combinação errada a 0,08% do total ganha por ter mais serviços.
  const exato = (total: number) => alvo != null && Math.abs(total - alvo) <= Math.max(100, Math.round(alvo * 0.0001));
  if (alvo != null && !exato(m.total) && comPreco.length <= 12) {
    // Conteúdo (serviço, quantidade, total) de uma montagem, sem a numeração:
    // duas combinações com o mesmo conteúdo (lotes idênticos) são a mesma resposta.
    const conteudo = (mm: Montagem) => mm.itens.filter((i) => i.tipo_linha === 'servico')
      .map((i) => `${(i.descricao ?? '').slice(0, 50)}|${i.quantidade ?? ''}|${i.preco_total ?? ''}`).sort().join('\n');
    let melhor: { lista: Trecho[]; m: Montagem; servicos: number; conteudo: string; exato: boolean } | null = null;
    let empates = 0;
    for (let mask = 1; mask < 1 << comPreco.length; mask++) {
      const lista = comPreco.filter((_, b) => mask & (1 << b));
      const tentativa = montar(naOrdem(lista));
      if (!fecha(tentativa.total)) continue;
      const ex = exato(tentativa.total);
      const servicos = tentativa.itens.filter((i) => i.tipo_linha === 'servico').length;
      const ganha = !melhor || (ex && !melhor.exato) || (ex === melhor.exato && servicos > melhor.servicos);
      if (ganha) { melhor = { lista, m: tentativa, servicos, conteudo: conteudo(tentativa), exato: ex }; empates = 0; }
      else if (ex === melhor!.exato && servicos === melhor!.servicos && conteudo(tentativa) !== melhor!.conteudo) empates++;
    }
    // A montagem padrão já fechava na margem e nenhuma combinação fecha exato: fica a padrão.
    if (melhor && !melhor.exato && fecha(m.total)) melhor = null;
    if (melhor && empates === 0) {
      escolhidos = naOrdem(melhor.lista);
      m = melhor.m;
      const fora = trechos.filter((t) => !escolhidos.includes(t)).map((t) => t.paginas);
      avisos.push(
        `Trechos escolhidos pela conferência com o total do edital: usadas as páginas ${escolhidos.map((t) => t.paginas).join(', ')}` +
          (fora.length ? `; ignoradas ${fora.join(', ')}` : '') + '.',
      );
      descartes.length = 0;
    }
  }
  if (descartes.length > 0) {
    avisos.push(`O PDF traz a planilha mais de uma vez. Ignoradas: ${descartes.join('; ')}.`);
  }
  avisos.push(...m.avisos);
  return m.itens;
}

/**
 * Consolida os blocos. O total do edital é o juiz também da limpeza da virada
 * de página: se tirar as linhas "repetidas" deixa o total fora e mantê-las
 * fecha exato (lotes idênticos e curtos em sequência), ficam.
 */
export function consolidarBlocos(blocosEntrada: BlocoResultado[]): Consolidado {
  const r = consolidarInterno(blocosEntrada, true);
  const alvo = r.validacao.total_edital_com_bdi;
  if (alvo == null || r.validacao.itens_duplicados_removidos === 0) return r;
  const fechaExato = (c: Consolidado) => Math.abs(cents(c.validacao.total_servicos) - cents(alvo)) <= Math.max(100, Math.round(cents(alvo) * 0.0001));
  if (fechaExato(r)) return r;
  const sem = consolidarInterno(blocosEntrada, false);
  if (!fechaExato(sem)) return r;
  sem.avisos.unshift(
    `Linhas iguais na virada de página foram mantidas: são lotes idênticos, e só assim a soma fecha com o total do edital.`,
  );
  return sem;
}

function consolidarInterno(blocosEntrada: BlocoResultado[], tirarEmenda: boolean): Consolidado {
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
    const doBloco: ItemFinal[] = [];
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
      doBloco.push(item);
    }
    // A virada de página repete as últimas linhas do bloco anterior no começo
    // deste (linha quebrada entre páginas, cabeçalho de continuação): tira a
    // emenda exata de até 3 linhas entre o fim do que já temos e o começo do
    // bloco. Só a emenda, e curta: com lotes idênticos em sequência, o fim de
    // um e o começo do outro são as mesmas linhas deslocadas — 13 linhas
    // "repetidas" eram um lote inteiro (antes, qualquer linha igual entre as 15
    // últimas saía).
    let emenda = 0;
    for (let k = tirarEmenda ? Math.min(3, doBloco.length, itens.length) : 0; k > 0; k--) {
      let igual = true;
      for (let j = 0; j < k && igual; j++) igual = assinatura(itens[itens.length - k + j]) === assinatura(doBloco[j]);
      if (igual) { emenda = k; break; }
    }
    duplicadosRemovidos += emenda;
    itens.push(...doBloco.slice(emenda));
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
  const selecionados = [...separarCopiasDaPlanilha(itens, avisos, numero(cabecalho.valor_total_com_bdi))];
  itens.length = 0;
  itens.push(...selecionados);
  const remetem = itens.filter((i) => i.tipo_linha === 'servico' && i.codigo && semComposicao(i));
  if (remetem.length > 0) {
    avisos.push(
      `${remetem.length} serviço(s) remetem a planilha anexa que não foi encontrada no PDF extraído ` +
        `(${remetem.slice(0, 5).map((i) => `${i.item_codigo} "${(i.descricao ?? '').slice(0, 40)}"`).join('; ')}): ` +
        'entram como valor fechado (composição própria com o preço do edital, um item só) — confira no ' +
        'Orçafascio ou anexe o PDF do detalhamento.',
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

  // ---- item_codigo único e numérico -----------------------------------------
  // O Orçafascio só aceita numeração 1, 1.1, 1.1.1… sem repetir. Os lotes já
  // saem numerados; se ainda sobrar código repetido (ou não numérico), ele vira
  // o próximo número livre entre os irmãos — nunca "1.1#2". Os filhos de uma
  // linha renumerada seguem o pai.
  const usados = new Set<string>();
  const maiorFilho = new Map<string, number>();
  const registrar = (c: string) => {
    usados.add(c);
    const pai = paiPorCodigo(c) ?? '';
    const ultimo = Number(c.split('.').pop());
    if (Number.isFinite(ultimo)) maiorFilho.set(pai, Math.max(maiorFilho.get(pai) ?? 0, ultimo));
  };
  const renomeados: [string, string][] = []; // prefixo antigo → novo, enquanto durarem os filhos
  for (const it of itens) {
    let c = it.item_codigo;
    for (const [velho, novo] of renomeados) {
      if (c.startsWith(`${velho}.`)) { c = novo + c.slice(velho.length); break; }
    }
    if (!/^\d+(\.\d+)*$/.test(c) || usados.has(c)) {
      const pai = /^\d+(\.\d+)*$/.test(c) ? (paiPorCodigo(c) ?? '') : '';
      const n = (maiorFilho.get(pai) ?? 0) + 1;
      const novo = pai ? `${pai}.${n}` : String(n);
      renomeados.unshift([it.item_codigo, novo]);
      c = novo;
    }
    if (c !== it.item_codigo) {
      it.metadata.item_codigo_original ??= it.item_codigo;
      it.item_codigo = c;
      it.item_nivel = nivelPorCodigo(c);
      it.item_pai_codigo = paiPorCodigo(c);
    }
    registrar(c);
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

  // ---- Valor fechado -------------------------------------------------------
  // Serviço com preço mas sem código de banco ("Planilha anexa", "Verba", sem
  // código) não existe em base nenhuma: o Passo 2 o descartava e o orçamento
  // perdia o valor inteiro (TESTE BATALHA 3.5.1 Iluminação, R$ 27.220,50).
  // Vira composição própria de valor fechado: o Passo 1 cria no MyBase com o
  // preço do edital como item único. Código único por linha — duas linhas
  // "Planilha anexa" não podem cair na mesma composição.
  for (const it of itens) {
    if (it.tipo_linha !== 'servico' || it.subitens.length > 0) continue;
    if (!(it.fonte == null || it.fonte === 'OUTRA') || !semComposicao(it)) continue;
    const total = it.preco_total ?? (it.quantidade != null && it.preco_unitario_com_bdi != null
      ? it.quantidade * it.preco_unitario_com_bdi : 0);
    if (!(total > 0)) continue;
    if (it.codigo) it.metadata.codigo_original = it.codigo;
    it.codigo = `VF ${it.item_codigo}`;
    it.fonte = 'PROPRIA';
    it.metadata.valor_fechado = true;
    it.metadata.fonte_inferida = 'PROPRIA (valor fechado: sem código de banco na planilha)';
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
