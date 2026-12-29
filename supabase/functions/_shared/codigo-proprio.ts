// =============================================================================
// Código das composições próprias do edital no MyBase do Orçafascio.
//
// O MyBase é UM SÓ para a empresa inteira, e códigos como "COMP.01" aparecem
// em quase todo edital. Sem algo que separe as licitações, a segunda que tem
// "COMP.01" reaproveita a da primeira, com descrição e preço de outra obra
// (visto: locação 1077 m² × R$ 4.851 = R$ 5.228.008). Por isso o código leva
// o começo do ID da licitação.
//
// Formato atual (2): o código do edital na frente, intacto, e a licitação no
// fim — "COMP.02-B8B5F8". É o que aparece no orçamento.
//
// Formato antigo (1), até dez/2026: "B8B5F8_COMP_02", e o insumo de valor
// fechado ainda ganhava "FALLBACK_" na frente. O orçamentista não reconhecia
// o código do edital ("no edital é só COMP.02"). Licitações cujo Passo 1 rodou
// no formato antigo continuam com ele até o Passo 1 rodar de novo: o Passo 1
// grava `cadastro_resumo.mybase.formato_codigo` e o Passo 2 segue o que estiver
// gravado, para os dois passos sempre apontarem para a mesma composição.
// =============================================================================

export const FORMATO_CODIGO_ATUAL = 2;

/** Limite de tamanho do campo `code` do MyBase. */
const MAX_CODE = 50;

/** As 6 primeiras letras/dígitos do ID da licitação, em maiúsculas. */
export function marcaLicitacao(licitacaoId: string): string {
  return licitacaoId.slice(0, 6).toUpperCase().replace(/[^A-Z0-9]/g, '');
}

function semAcentoMaiusculo(raw: string): string {
  return raw.normalize('NFD').replace(/[\u0300-\u036f]/g, '').toUpperCase().trim();
}

/** Limpeza do formato antigo, mantida igual para achar o que já existe. */
function limparLegado(raw: string): string {
  return semAcentoMaiusculo(raw)
    .replace(/[^A-Z0-9_-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 40);
}

/**
 * Limpeza do formato atual: mantém o ponto, que é como o edital escreve
 * ("COMP.02"). Com DOIS ou mais pontos ("1.2.3") os pontos viram "_": o
 * find_by_code do Orçafascio responde 500 para códigos assim, e aí a busca
 * cai na listagem página a página, que é lenta e só vê as 500 primeiras.
 */
function limparEdital(raw: string): string {
  const limpo = semAcentoMaiusculo(raw)
    .replace(/[^A-Z0-9._-]/g, '_')
    .replace(/_+/g, '_')
    .replace(/_*\._*/g, '.') // "COMP. 02" → "COMP.02"
    .replace(/^[._-]+|[._-]+$/g, '');
  const pontos = (limpo.match(/\./g) ?? []).length;
  return (pontos > 1 ? limpo.replace(/\./g, '_') : limpo).slice(0, 40);
}

/**
 * Código da composição própria no MyBase.
 *
 * `extra` vai entre o código e a licitação ("COMP.02-SD-B8B5F8") e serve para
 * dar outro código a algo que não pode ter o mesmo da linha do orçamento.
 */
export function codigoProprio(
  codigoEdital: string | null | undefined,
  itemCodigo: string,
  licitacaoId: string,
  formato: number = FORMATO_CODIGO_ATUAL,
  extra = '',
): string {
  const marca = marcaLicitacao(licitacaoId);
  if (formato < 2) {
    const base = codigoEdital && codigoEdital.trim()
      ? limparLegado(codigoEdital)
      : `COMPOSIC_${limparLegado(itemCodigo)}`;
    return `${marca}_${base}`.slice(0, MAX_CODE);
  }
  const doEdital = codigoEdital && codigoEdital.trim() ? limparEdital(codigoEdital) : '';
  // Sem código no edital, usa o número do item. Aqui os pontos viram "_":
  // "1.1.1" tem vários pontos, e o find_by_code do Orçafascio responde 500
  // para alguns códigos assim.
  const base = doEdital || `COMPOSIC_${limparLegado(itemCodigo)}`;
  const cauda = `${extra ? `-${extra}` : ''}-${marca}`;
  return `${base.slice(0, MAX_CODE - cauda.length)}${cauda}`;
}

/**
 * Código da composição que ficou SEM detalhamento no edital. Ela não entra no
 * orçamento: no lugar dela vai um insumo de valor fechado, que leva o código
 * limpo ("COMP.02-B8B5F8"). A composição recebe outro ("COMP.02-SD-B8B5F8")
 * para não haver uma composição e um insumo com o mesmo código no MyBase.
 */
export function codigoComposicaoSemDetalhe(
  codigoEdital: string | null | undefined,
  itemCodigo: string,
  licitacaoId: string,
): string {
  return codigoProprio(codigoEdital, itemCodigo, licitacaoId, FORMATO_CODIGO_ATUAL, 'SD');
}

/**
 * O sub-item gravado é o insumo de valor fechado (preço do edital, sem
 * detalhamento)? No formato antigo o código começava com "FALLBACK_"; no
 * atual é o próprio código visível da composição — nenhum insumo de verdade
 * tem o mesmo código da composição em que está.
 */
export function ehInsumoValorFechado(
  codigoSubItem: string | null | undefined,
  codigoVisivelDaComposicao: string,
): boolean {
  const c = String(codigoSubItem ?? '');
  return c.startsWith('FALLBACK_') || (c !== '' && c === codigoVisivelDaComposicao);
}

/** Item do orçamento que o próprio OrçaPav criou no MyBase para esta licitação. */
export function ehCodigoNosso(codigo: string, licitacaoId: string): boolean {
  const marca = marcaLicitacao(licitacaoId);
  return codigo.startsWith(`ITEM_${marca}_`) ||
    codigo.startsWith('FALLBACK_') ||
    codigo.endsWith(`-${marca}`);
}
