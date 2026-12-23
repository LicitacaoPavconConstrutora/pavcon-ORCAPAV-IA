// =============================================================================
// Proposta readequada calculada SOBRE A PROPOSTA INICIAL (dez/2026)
// =============================================================================
// Na Pavcon a "proposta inicial" é o orçamento base cadastrado no Orçafascio
// (Passo 2). A readequada parte dele: o desconto incide sobre os preços desse
// orçamento e a mão de obra é a que o próprio Orçafascio separa em cada item
// (price_type_mdo), a mesma que o "Ajustar valor → Somente Preços" preserva.
// Assim o valor mostrado no OrçaPav é o que o Orçafascio vai dar.
//
// Entrada: o JSON de GET /orc/orcamentos/lista_de_itens?id=... (árvore de
// etapas e itens). Módulo puro, sem rede: testado em tests/proposta-sobre-inicial.test.mjs.
// =============================================================================

export interface ItemInicial {
  item_codigo: string;
  descricao: string;
  base: string;
  codigo: string;
  unidade: string;
  quantidade: number;
  /** PU sem BDI no orçamento inicial */
  preco: number;
  /** parte de mão de obra do PU sem BDI */
  mo: number;
  bdi_pct: number;
  /** PU com BDI e total com BDI, como o Orçafascio mostra */
  preco_com_bdi: number;
  total_com_bdi: number;
}

export interface OrcamentoInicial {
  itens: ItemInicial[];
  total_com_bdi: number;
  mo_com_bdi: number;
}

type No = Record<string, unknown> & { kind?: string; items?: Record<string, No> };
const num = (v: unknown) => {
  const n = Number(v);
  return Number.isFinite(n) ? n : 0;
};
const trunc2 = (v: number) => Math.floor(v * 100 + 1e-7) / 100;
const round2 = (v: number) => Math.round(v * 100) / 100;

/** Achata a árvore do lista_de_itens nos itens com preço (composição ou insumo). */
export function lerOrcamentoInicial(json: { items?: Record<string, No>; prices?: Record<string, unknown> }): OrcamentoInicial {
  const itens: ItemInicial[] = [];
  const visitar = (nos: Record<string, No> | undefined) => {
    const lista = Object.values(nos ?? {}).sort((a, b) => num(a.table_index) - num(b.table_index));
    for (const no of lista) {
      if (no.kind === 'composition' || no.kind === 'resource') {
        itens.push({
          item_codigo: String(no.itemization ?? ''),
          descricao: String(no.descr ?? ''),
          base: String(no.base ?? ''),
          codigo: String(no.code ?? ''),
          unidade: String(no.unity ?? ''),
          quantidade: num(no.qty),
          preco: num(no.price),
          mo: num(no.price_type_mdo),
          bdi_pct: num(no.pct_bdi_applied),
          preco_com_bdi: num(no.price_plus_bdi),
          total_com_bdi: num(no.total_price_plus_bdi),
        });
      }
      if (no.items && typeof no.items === 'object') visitar(no.items);
    }
  };
  visitar(json.items);
  const somaItens = round2(itens.reduce((s, i) => s + i.total_com_bdi, 0));
  const total = num(json.prices?.price_plus_bdi) || somaItens;
  const moTopo = num(json.prices?.price_type_mdo);
  const moItens = itens.reduce((s, i) => s + i.mo * i.quantidade * (1 + i.bdi_pct / 100), 0);
  return { itens, total_com_bdi: total, mo_com_bdi: round2(moTopo || moItens) };
}

export interface ItemReadequado {
  item_codigo: string;
  descricao: string;
  fonte: string;
  codigo: string;
  unidade: string;
  quantidade: number;
  pu_edital_sem_bdi: number;
  pu_edital_com_bdi: number;
  total_edital: number;
  mo_unitario: number;
  pct_mo: number;
  metodo_mo: 'orcafascio' | 'linear';
  pu_proposta_sem_bdi: number;
  pu_proposta_com_bdi: number;
  total_proposta: number;
  desconto_efetivo_item_pct: number;
  obs: string;
}

export interface ResultadoReadequada {
  /** total da proposta inicial (orçamento base no Orçafascio), com BDI */
  total_inicial: number;
  total_proposta: number;
  economia: number;
  desconto_percentual: number;
  desconto_efetivo_global_pct: number;
  mo_com_bdi: number;
  descontavel_com_bdi: number;
  itens: ItemReadequado[];
}

/**
 * Prévia da readequada: em cada item, PU novo = MO + (PU − MO) × (1 − p)
 * ("Somente Preços"); com desconto linear, PU × (1 − p) (Ajuste RDC).
 * O total final é o que o Orçafascio calcular (ele ajusta insumo a insumo e
 * arredonda lá dentro); esta prévia fica a poucos reais dele.
 */
export function calcularSobreInicial(
  inicial: OrcamentoInicial,
  descontoPct: number,
  opcoes: { linear?: boolean } = {},
): ResultadoReadequada {
  if (!Number.isFinite(descontoPct) || descontoPct <= 0 || descontoPct >= 100) {
    throw new Error(`Desconto inválido: ${descontoPct} (deve ficar entre 0 e 100).`);
  }
  const f = 1 - descontoPct / 100;
  let totalNovo = 0;
  const itens: ItemReadequado[] = inicial.itens.map((it) => {
    const mo = opcoes.linear ? 0 : Math.min(it.mo, it.preco);
    const puSem = round2(mo + (it.preco - mo) * f);
    const puCom = trunc2(puSem * (1 + it.bdi_pct / 100));
    const total = round2(puCom * it.quantidade);
    totalNovo += total;
    return {
      item_codigo: it.item_codigo,
      descricao: it.descricao,
      fonte: it.base,
      codigo: it.codigo,
      unidade: it.unidade,
      quantidade: it.quantidade,
      pu_edital_sem_bdi: it.preco,
      pu_edital_com_bdi: it.preco_com_bdi,
      total_edital: it.total_com_bdi,
      mo_unitario: it.mo,
      pct_mo: it.preco > 0 ? round2((it.mo / it.preco) * 100) : 0,
      metodo_mo: opcoes.linear ? 'linear' : 'orcafascio',
      pu_proposta_sem_bdi: puSem,
      pu_proposta_com_bdi: puCom,
      total_proposta: total,
      desconto_efetivo_item_pct: it.total_com_bdi > 0 ? round2(((it.total_com_bdi - total) / it.total_com_bdi) * 100) : 0,
      obs: opcoes.linear ? 'Desconto linear: preço inteiro, mão de obra inclusive.' : 'MO do próprio Orçafascio preservada.',
    };
  });
  // Usa a soma dos itens do orçamento como referência (é o que a prévia recalcula).
  const somaInicial = round2(inicial.itens.reduce((s, i) => s + i.total_com_bdi, 0));
  const totalInicial = Math.abs(somaInicial - inicial.total_com_bdi) < 1 ? inicial.total_com_bdi : somaInicial;
  totalNovo = round2(totalNovo);
  const mo = opcoes.linear ? 0 : inicial.mo_com_bdi;
  return {
    total_inicial: totalInicial,
    total_proposta: totalNovo,
    economia: round2(totalInicial - totalNovo),
    desconto_percentual: descontoPct,
    desconto_efetivo_global_pct: totalInicial > 0 ? round2(((totalInicial - totalNovo) / totalInicial) * 100) : 0,
    mo_com_bdi: mo,
    descontavel_com_bdi: round2(totalInicial - mo),
    itens,
  };
}

/** % sobre a parte descontável para a proposta chegar a `valorAlvo`. */
export function descontoParaValor(inicial: OrcamentoInicial, valorAlvo: number, linear = false): number | null {
  const descontavel = inicial.total_com_bdi - (linear ? 0 : inicial.mo_com_bdi);
  if (!(descontavel > 0) || !(valorAlvo > 0) || valorAlvo >= inicial.total_com_bdi) return null;
  const p = ((inicial.total_com_bdi - valorAlvo) / descontavel) * 100;
  return p > 0 && p < 100 ? p : null;
}
