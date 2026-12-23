// =============================================================================
// Cálculo único da proposta (edital e readequada)
// =============================================================================
// FONTE ÚNICA. O arquivo frontend/src/lib/calculo-proposta.ts é uma cópia
// idêntica (o teste scripts/test-calculo-proposta.mjs falha se divergirem).
// Não importa nada de Deno nem de Node: roda nos dois lados.
//
// Fórmula (por item), toda em decimal exato (BigInt), arredondando para
// centavos em cada passo, como o edital e o Orçafascio fazem:
//
//   PU_edital_com_BDI = r2(PU_sem_BDI × (1 + BDI))         (ou o PU c/ BDI do edital)
//   total_edital_item = r2(qtd × PU_edital_com_BDI)
//   MO_unit           = Σ coef × PU dos subitens de mão de obra (próprias)
//                       ou PU_sem_BDI × %MO do banco (estimado; exige aceite)
//   PU_prop_sem_BDI   = r2(PU_sem_BDI − (PU_sem_BDI − MO_unit) × desconto)
//   PU_prop_com_BDI   = min(r2(PU_prop_sem_BDI × (1 + BDI)), PU_edital_com_BDI)
//   total_prop_item   = r2(qtd × PU_prop_com_BDI)
//
// r2 = truncar (padrão) ou arredondar em 2 casas, conforme o modo do edital.
// =============================================================================

export type ModoArredondamento = 'truncar' | 'arredondar';
export type MetodoMo = 'exato_propria' | 'estimado_banco' | 'sem_mo' | 'orcafascio' | 'linear';

export interface SubitemCalculo {
  classe?: string | null;
  unidade?: string | null;
  descricao?: string | null;
  coeficiente: number | string | null;
  preco_unitario: number | string | null;
}

export interface ItemCalculo {
  id?: string;
  item_codigo?: string | null;
  descricao?: string | null;
  fonte?: string | null;
  codigo?: string | null;
  unidade?: string | null;
  quantidade: number | string | null;
  pu_sem_bdi: number | string | null;
  /** PU com BDI publicado no edital. Quando vem, é o valor oficial do item. */
  pu_com_bdi?: number | string | null;
  subitens?: SubitemCalculo[];
}

export interface OpcoesCalculo {
  bdiPercentual: number;
  descontoPercentual: number;
  modo?: ModoArredondamento;
  /** % de mão de obra por banco, usado só quando não há decomposição. */
  pctMoPorBanco?: Record<string, number>;
  /** Edital exige desconto linear (Ajuste RDC no Orçafascio): o desconto vale
   * sobre o preço inteiro, mão de obra inclusive. Padrão: false ("Somente
   * Preços", a MO fica igual — Acórdão 938/2014 TCU). */
  descontoLinear?: boolean;
}

export interface ItemResultado {
  id?: string;
  item_codigo: string | null;
  descricao: string | null;
  fonte: string | null;
  codigo: string | null;
  unidade: string | null;
  quantidade: number;
  pu_edital_sem_bdi: number;
  pu_edital_com_bdi: number;
  total_edital: number;
  mo_unitario: number;
  pct_mo: number;
  metodo_mo: MetodoMo;
  pu_proposta_sem_bdi: number;
  pu_proposta_com_bdi: number;
  total_proposta: number;
  desconto_efetivo_item_pct: number;
  obs: string;
}

export interface ResultadoCalculo {
  bdi_percentual: number;
  desconto_percentual: number;
  modo: ModoArredondamento;
  total_edital: number;
  total_proposta: number;
  economia: number;
  desconto_efetivo_global_pct: number;
  /** true quando algum item usou % de MO estimado por banco. */
  requer_aceite_mo_estimada: boolean;
  itens_mo_estimada: number;
  itens: ItemResultado[];
  alertas: string[];
}

export const PCT_MO_PADRAO_POR_BANCO: Record<string, number> = {
  SINAPI: 27,
  SICRO: 15,
  SICRO3: 15,
  SEINFRA: 25,
  ORSE: 25,
  SBC: 25,
  SETOP: 22,
  EMBASA: 25,
  OUTRA: 25,
};

// ---------------------------------------------------------------------------
// Decimal exato: valores em BigInt com 6 casas (1 = 1_000_000).
// ---------------------------------------------------------------------------
const CASAS = 6;
const ESCALA = BigInt(10) ** BigInt(CASAS);
const ZERO = BigInt(0);
const CEM = BigInt(100);

/** Converte número/string decimal para BigInt na escala de 6 casas. */
export function paraDecimal(v: number | string | null | undefined): bigint {
  if (v == null || v === '') return ZERO;
  let s: string;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) throw new Error(`Valor numérico inválido: ${v}`);
    s = v.toFixed(CASAS);
  } else {
    s = v.trim().replace(',', '.');
    if (!/^-?\d+(\.\d+)?$/.test(s)) throw new Error(`Valor numérico inválido: "${v}"`);
  }
  const neg = s.startsWith('-');
  if (neg) s = s.slice(1);
  const [int, frac = ''] = s.split('.');
  // casas além de 6 são truncadas (entrada já vem com no máximo 4–6 casas)
  const fracPad = (frac + '0'.repeat(CASAS)).slice(0, CASAS);
  const n = BigInt(int) * ESCALA + BigInt(fracPad);
  return neg ? -n : n;
}

/** numerador/denominador → centavos, truncando ou arredondando (valores ≥ 0). */
function paraCentavos(num: bigint, den: bigint, modo: ModoArredondamento): bigint {
  if (num < ZERO) return -paraCentavos(-num, den, modo);
  const n = num * CEM;
  if (modo === 'truncar') return n / den;
  return (n * BigInt(2) + den) / (den * BigInt(2));
}

const centavosParaDecimal = (c: bigint): bigint => c * (ESCALA / CEM);
const paraNumero = (d: bigint): number => Number(d) / Number(ESCALA);
const centavosParaNumero = (c: bigint): number => Number(c) / 100;

/** r2(a × b), a e b em escala decimal. Retorna centavos. */
export function multiplicarEmCentavos(
  a: bigint,
  b: bigint,
  modo: ModoArredondamento,
): bigint {
  return paraCentavos(a * b, ESCALA * ESCALA, modo);
}

const PADRAO_MO_SUBITEM = /COM ENCARGOS/i;

/** Subitem é mão de obra: classe explícita ou insumo horário "com encargos". */
export function ehMaoDeObra(s: SubitemCalculo): boolean {
  const classe = String(s.classe ?? '').toUpperCase();
  if (classe === 'MAO_DE_OBRA') return true;
  if (classe && classe !== 'INSUMO' && classe !== 'OUTRO') return false;
  const un = String(s.unidade ?? '').trim().toUpperCase();
  return un === 'H' && PADRAO_MO_SUBITEM.test(String(s.descricao ?? ''));
}

export function calcularPropostaItens(
  itens: ItemCalculo[],
  opcoes: OpcoesCalculo,
): ResultadoCalculo {
  const modo: ModoArredondamento = opcoes.modo ?? 'truncar';
  const { bdiPercentual, descontoPercentual } = opcoes;
  if (!Number.isFinite(bdiPercentual) || bdiPercentual < 0 || bdiPercentual > 100) {
    throw new Error(`BDI inválido: ${bdiPercentual}`);
  }
  if (!Number.isFinite(descontoPercentual) || descontoPercentual <= 0 || descontoPercentual >= 100) {
    throw new Error(`Desconto inválido: ${descontoPercentual} (deve ficar entre 0 e 100).`);
  }
  const pctBanco = { ...PCT_MO_PADRAO_POR_BANCO, ...(opcoes.pctMoPorBanco ?? {}) };
  const bdi = paraDecimal(bdiPercentual);
  const desconto = paraDecimal(descontoPercentual);
  const fatorBdi = ESCALA * CEM + bdi; // (100 + BDI) em escala, ÷100 no final

  const alertas = new Set<string>();
  const resultado: ItemResultado[] = [];
  let totalEdital = ZERO;
  let totalProposta = ZERO;
  let itensEstimados = 0;

  for (const it of itens) {
    const qtd = paraDecimal(it.quantidade);
    // Sem PU sem BDI na planilha (muitos editais só publicam o PU com BDI —
    // TESTE BATALHA: 30 de 53 serviços), ele sai do PU com BDI: com ÷ (1+BDI).
    // Antes virava ZERO e o item inteiro sumia da proposta (R$ 86 mil numa
    // obra de R$ 478 mil).
    const semInformado = it.pu_sem_bdi != null && it.pu_sem_bdi !== '';
    const comInformado = it.pu_com_bdi != null && it.pu_com_bdi !== '';
    const puSem = semInformado || !comInformado
      ? paraDecimal(it.pu_sem_bdi)
      : (paraDecimal(it.pu_com_bdi) * ESCALA * CEM) / fatorBdi;
    const fonte = it.fonte ? String(it.fonte).toUpperCase().trim() : null;
    if (qtd < ZERO || puSem < ZERO) {
      throw new Error(`Item ${it.item_codigo ?? '?'} com quantidade ou preço negativo.`);
    }

    // PU edital com BDI: o publicado manda; sem ele, calcula.
    const puComCalc = paraCentavos(puSem * fatorBdi, ESCALA * ESCALA * CEM, modo);
    const puComEdital = it.pu_com_bdi != null && it.pu_com_bdi !== ''
      ? paraCentavos(paraDecimal(it.pu_com_bdi), ESCALA, 'arredondar')
      : puComCalc;
    const totalEditalItem = multiplicarEmCentavos(qtd, centavosParaDecimal(puComEdital), modo);

    // Mão de obra unitária (escala decimal)
    let mo = ZERO;
    let metodo: MetodoMo = 'sem_mo';
    let obs = '';
    const subs = it.subitens ?? [];
    if (opcoes.descontoLinear) {
      obs = 'Desconto linear (exigido pelo edital): aplicado sobre o preço inteiro, mão de obra inclusive.';
    } else if (fonte === 'PROPRIA' && subs.length > 0) {
      for (const s of subs) {
        if (!ehMaoDeObra(s)) continue;
        mo += (paraDecimal(s.coeficiente) * paraDecimal(s.preco_unitario)) / ESCALA;
      }
      metodo = 'exato_propria';
      if (mo > puSem) {
        obs = 'MO dos subitens maior que o PU do item; limitada ao PU.';
        mo = puSem;
      }
    } else if (fonte) {
      const chave = fonte in pctBanco ? fonte : 'OUTRA';
      const pct = paraDecimal(pctBanco[chave]);
      mo = (puSem * pct) / (ESCALA * CEM);
      metodo = 'estimado_banco';
      itensEstimados++;
      obs = fonte === 'PROPRIA'
        ? `Composição própria sem decomposição: MO estimada em ${pctBanco[chave]}%.`
        : `MO estimada pela média do banco ${chave} (${pctBanco[chave]}%).`;
      alertas.add(
        fonte === 'PROPRIA'
          ? 'Há composições próprias sem subitens: a MO delas foi estimada, não calculada.'
          : `Itens ${chave}: % de MO estimado pela média do banco, não pela decomposição real.`,
      );
    } else {
      obs = 'Sem fonte: desconto aplicado sobre o preço inteiro.';
    }

    // PU proposta sem BDI = PU − (PU − MO) × desconto
    const descontavel = puSem - mo;
    const puPropSem = paraCentavos(
      puSem * ESCALA * CEM - descontavel * desconto,
      ESCALA * ESCALA * CEM,
      modo,
    );
    let puPropCom = paraCentavos(
      centavosParaDecimal(puPropSem) * fatorBdi,
      ESCALA * ESCALA * CEM,
      modo,
    );
    if (puPropCom > puComEdital) {
      puPropCom = puComEdital;
      obs = (obs ? obs + ' ' : '') + 'PU da proposta limitado ao PU do edital.';
    }
    const totalPropItem = multiplicarEmCentavos(qtd, centavosParaDecimal(puPropCom), modo);

    totalEdital += totalEditalItem;
    totalProposta += totalPropItem;

    const pctMo = puSem > ZERO ? Number((mo * BigInt(10000)) / puSem) / 100 : 0;
    resultado.push({
      id: it.id,
      item_codigo: it.item_codigo ?? null,
      descricao: it.descricao ?? null,
      fonte,
      codigo: it.codigo ?? null,
      unidade: it.unidade ?? null,
      quantidade: paraNumero(qtd),
      pu_edital_sem_bdi: paraNumero(puSem),
      pu_edital_com_bdi: centavosParaNumero(puComEdital),
      total_edital: centavosParaNumero(totalEditalItem),
      mo_unitario: paraNumero(mo),
      pct_mo: pctMo,
      metodo_mo: metodo,
      pu_proposta_sem_bdi: centavosParaNumero(puPropSem),
      pu_proposta_com_bdi: centavosParaNumero(puPropCom),
      total_proposta: centavosParaNumero(totalPropItem),
      desconto_efetivo_item_pct: totalEditalItem > ZERO
        ? Number(((totalEditalItem - totalPropItem) * BigInt(10000)) / totalEditalItem) / 100
        : 0,
      obs,
    });
  }

  const economia = totalEdital - totalProposta;
  return {
    bdi_percentual: bdiPercentual,
    desconto_percentual: descontoPercentual,
    modo,
    total_edital: centavosParaNumero(totalEdital),
    total_proposta: centavosParaNumero(totalProposta),
    economia: centavosParaNumero(economia),
    desconto_efetivo_global_pct: totalEdital > ZERO
      ? Number((economia * BigInt(1000000)) / totalEdital) / 10000
      : 0,
    requer_aceite_mo_estimada: itensEstimados > 0,
    itens_mo_estimada: itensEstimados,
    itens: resultado,
    alertas: Array.from(alertas),
  };
}

/** Escapa célula de CSV (separador ;) contra injeção de fórmula no Excel. */
export function celulaCsv(v: unknown): string {
  let s = v == null ? '' : String(v);
  const numerico = /^-?\d+([.,]\d+)?$/.test(s);
  if (!numerico && /^[=+\-@\t\r]/.test(s)) s = `'${s}`;
  if (/[;"\n\r]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}
