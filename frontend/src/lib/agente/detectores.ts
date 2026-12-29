// =============================================================================
// Detectores do agente de suporte
// =============================================================================
// Cada detector é uma função pura que recebe contexto da licitação e
// retorna 0+ diagnósticos. Padrão: detectores são fáceis de testar
// isoladamente e fáceis de adicionar.
//
// Adicionar um detector novo:
//   1. Criar função `detectarX(ctx): Diagnostico[]`
//   2. Registrar em DETECTORES no final do arquivo
//   3. Implementar `acao_acionavel` correspondente em ações.ts
// =============================================================================

export type Severidade = 'info' | 'aviso' | 'erro' | 'sucesso';

export interface Diagnostico {
  tipo: string;
  severidade: Severidade;
  titulo: string;
  mensagem?: string;
  sugestao?: string;
  acao_acionavel?: {
    tipo: string;
    params: Record<string, unknown>;
    label: string;
  };
  contexto?: Record<string, unknown>;
}

export interface ContextoAnalise {
  licitacao: {
    id: string;
    status: string;
    titulo: string;
    orcafascio_orcamento_base_id: string | null;
    valor_total_edital?: number | null;
    cadastro_resumo: {
      cadastrado_em?: string;
      bancos_configurados?: string[];
      warnings?: string[];
      total_itens_batch?: number;
    } | null;
  };
  /** Total dos itens 'servico' somados (do banco Pavcon). */
  totalExtraidoServicos?: number;
  /** Total atual do orçamento no Orçafascio (lido via API ou cache). */
  totalOrcamentoOrcafascio?: number | null;
  cabecalho: {
    uf?: string;
    bdi_percentual?: number | string;
    data_base_descricao?: string;
    bases_utilizadas?: string[];
    com_desoneracao?: boolean;
  } | null;
  servicos: Array<{
    item_codigo: string;
    descricao: string;
    fonte: string | null;
    codigo: string | null;
    orcafascio_composition_id: string | null;
  }>;
  // Sub-itens com codes na tabela orcafascio_code_mappings sem substituto
  codesPendentes: Array<{
    fonte_original: string;
    codigo_original: string;
    descricao: string | null;
  }>;
  /**
   * O que está de fato no Orçafascio (proposta inicial = orçamento base),
   * lido na hora da análise. Quando existe, manda sobre as suposições feitas
   * a partir da extração (códigos "descontinuados", composições vazias...).
   */
  orcafascio?: {
    total_inicial: number;
    total_edital: number;
    diferenca: number;
    acima_do_orgao: boolean;
    itens_acima: Array<{ item_codigo: string; descricao: string; pu_edital: number | null; pu_inicial: number | null; qtd_edital: number | null; qtd_inicial: number | null; diferenca: number }>;
    itens_zerados: Array<{ item_codigo: string; descricao: string; codigo: string }>;
    faltando_no_orcafascio: Array<{ item_codigo: string; descricao: string; total_edital: number }>;
  } | null;
  /** Erro ao ler o Orçafascio (sessão, orçamento apagado...). */
  orcafascioErro?: string | null;
  // Composições próprias sem detalhamento (sem sub-itens)
  composicoesVazias: Array<{
    item_codigo: string;
    codigo: string | null;
    descricao: string;
  }>;
  // Resultado da 2ª passada de conferência (auditoria automática pós-extração
  // via Gemini Flash, ver supabase/functions/extracao-edital/conferencia-prompt.ts).
  // null quando a extração é antiga (rodou antes dessa etapa existir) ou a
  // conferência falhou silenciosamente.
  conferenciaResultado?: {
    itens_verificados: number;
    divergencias: Array<{
      item_codigo: string;
      tipo: 'invencao' | 'fora_de_ordem' | 'valor_divergente' | 'descricao_divergente' | 'item_faltando';
      detalhe: string;
    }>;
    // Preenchido quando a conferência falhou (a function grava o erro pra o
    // painel poder dizer "não auditado" em vez de ficar silencioso).
    erro?: string;
    versao?: string;
  } | null;
}

// =============================================================================
// Detector 1: codes descontinuados (legacy) sem mapeamento
// =============================================================================
function detectarCodesLegacy(ctx: ContextoAnalise): Diagnostico[] {
  // Com o orçamento lido no Orçafascio, o que vale é item zerado de verdade
  // (detectarItensZerados); a lista de mapeamentos pendentes vira ruído.
  if (ctx.orcafascio) return [];
  if (ctx.codesPendentes.length === 0) return [];
  // Conta por banco pra mensagem clara
  const porBanco = new Map<string, number>();
  for (const c of ctx.codesPendentes) {
    porBanco.set(c.fonte_original, (porBanco.get(c.fonte_original) ?? 0) + 1);
  }
  const breakdown = Array.from(porBanco.entries())
    .map(([b, n]) => `${b} (${n})`)
    .join(', ');
  return [{
    tipo: 'codes_descontinuados',
    severidade: 'erro',
    titulo: `${ctx.codesPendentes.length} código(s) do edital que não existem mais na tabela de preços`,
    mensagem: `Tabelas: ${breakdown}. Sem troca, esses itens podem entrar com preço zero.`,
    sugestao: 'Vou trocar cada um pelo código atual equivalente. Os próximos editais já usam a troca.',
    acao_acionavel: {
      tipo: 'mapping_inline',
      params: { codes: ctx.codesPendentes.slice(0, 20) },
      label: '🔁 Trocar os códigos agora',
    },
    contexto: { codes: ctx.codesPendentes.slice(0, 10) },
  }];
}

// =============================================================================
// Detector 2: composições PROPRIA sem detalhamento (criadas em branco)
// =============================================================================
function detectarComposicoesVazias(ctx: ContextoAnalise): Diagnostico[] {
  if (ctx.orcafascio) return []; // o Orçafascio diz o que está zerado de verdade
  if (ctx.composicoesVazias.length === 0) return [];
  return [{
    tipo: 'composicoes_vazias',
    severidade: 'aviso',
    titulo: `${ctx.composicoesVazias.length} composição(ões) do órgão sem a lista de insumos`,
    mensagem:
      'O edital não trouxe o detalhamento dessas composições. Elas entram no Orçafascio com o preço do edital, ' +
      'como um item fechado.',
    sugestao: 'Se o detalhamento estiver em outro anexo do edital, envie o anexo e eu leio de novo.',
    contexto: {
      composicoes: ctx.composicoesVazias.slice(0, 10).map((c) => ({
        codigo: c.codigo,
        descricao: c.descricao.slice(0, 80),
      })),
    },
  }];
}

// =============================================================================
// Detector 3: data_base_descricao genérica (alta chance de fallback)
// =============================================================================
function detectarDataBaseGenerica(ctx: ContextoAnalise): Diagnostico[] {
  if (ctx.orcafascio) return []; // orçamento já tem preço no Orçafascio: data-base não é mais o problema
  const desc = ctx.cabecalho?.data_base_descricao ?? '';
  if (!desc) {
    return [{
      tipo: 'data_base_ausente',
      severidade: 'erro',
      titulo: 'Não achei o mês de referência dos preços no edital',
      mensagem:
        'Sem esse mês, uso a tabela de preços do mês passado. Se o edital usou outro mês, ' +
        'alguns itens podem sair com preço diferente ou zerado.',
      sugestao: 'Informe o mês da tabela (ex.: "04/2026") e eu refaço com ele.',
      acao_acionavel: {
        tipo: 'definir_data_base_inline',
        params: {},
        label: '📅 Informar o mês',
      },
    }];
  }
  // Quando descrição menciona só 1 banco mas o edital usa múltiplos, alerta
  const bases = ctx.cabecalho?.bases_utilizadas ?? [];
  const bancosMencionados = bases.filter((b) =>
    new RegExp(b, 'i').test(desc),
  );
  if (bases.length > 1 && bancosMencionados.length < bases.length) {
    return [{
      tipo: 'data_base_incompleta',
      severidade: 'aviso',
      titulo: 'O edital não diz o mês de todas as tabelas de preço',
      mensagem:
        `Edital usa ${bases.join('+')} mas a descrição só menciona ${
          bancosMencionados.join('+') || 'nenhum'
        }. ` +
        'As outras tabelas vão usar o mesmo mês, o que pode mudar alguns preços.',
      sugestao:
        'Se souber, informe o mês de cada tabela (ex.: "SINAPI PI 02/2026, ORSE SE 01/2026").',
    }];
  }
  return [];
}

// =============================================================================
// Detector 4: bancos com UF fixa configurados com UF do edital
// =============================================================================
const BANCOS_UF_FIXA: Record<string, string> = {
  ORSE: 'SE', SBC: 'BA', SEINFRA: 'CE', SEDOP: 'PA',
  EMBASA: 'BA', SETOP: 'MG', FDE: 'SP', CPOS: 'SP',
  SUDECAP: 'MG', IOPES: 'ES', AGESUL: 'MS', EMOP: 'RJ',
  SCO: 'RJ', DERPR: 'PR', CAEMA: 'MA', CAERN: 'RN',
  COMPESA: 'PE',
};
/** @deprecated só informativo, sem ação: não aparece mais (dez/2026). */
export function detectarBancoUFFixa(ctx: ContextoAnalise): Diagnostico[] {
  const bases = ctx.cabecalho?.bases_utilizadas ?? [];
  const ufEdital = (ctx.cabecalho?.uf ?? '').toUpperCase();
  if (!ufEdital) return [];
  const conflitos: string[] = [];
  for (const b of bases) {
    const fixed = BANCOS_UF_FIXA[b.toUpperCase()];
    if (fixed && fixed !== ufEdital) {
      conflitos.push(`${b} (use ${fixed}, não ${ufEdital})`);
    }
  }
  if (conflitos.length === 0) return [];
  return [{
    tipo: 'banco_uf_fixa_conflito',
    severidade: 'info',
    titulo: `${conflitos.length} banco(s) com UF fixa — agente já trata`,
    mensagem: `Bancos: ${conflitos.join(', ')}. O sistema usa a UF do banco automaticamente, ignorando a UF do edital.`,
    sugestao: 'Nenhuma ação necessária — só pra visibilidade.',
  }];
}

// =============================================================================
// Detector 5: cadastro_resumo NULL com status fase1_concluida (incompleto)
// =============================================================================
function detectarCadastroIncompleto(ctx: ContextoAnalise): Diagnostico[] {
  if (ctx.licitacao.status !== 'fase1_concluida') return [];
  if (ctx.licitacao.cadastro_resumo) return [];
  return [{
    tipo: 'cadastro_incompleto',
    severidade: 'aviso',
    titulo: 'O cadastro no Orçafascio não terminou',
    mensagem: 'O orçamento pode ter ficado incompleto no Orçafascio.',
    sugestao: 'Clique em "Cadastrar tudo no Orçafascio" para terminar.',
  }];
}

// =============================================================================
// Detector 6: orçamento com muitos items (>= 280, risco de chunking 300)
// =============================================================================
function detectarOrcamentoGrande(ctx: ContextoAnalise): Diagnostico[] {
  if (ctx.orcafascio) return []; // já cadastrado: o que falta aparece em "faltando no Orçafascio"
  const total = ctx.servicos.length;
  if (total < 280) return [];
  return [{
    tipo: 'orcamento_grande_risco_chunking',
    severidade: 'aviso',
    titulo: `Orçamento grande (${total} serviços)`,
    mensagem: 'O Orçafascio recebe orçamentos grandes em partes, e às vezes alguma etapa não entra.',
    sugestao: 'Depois do cadastro eu confiro item por item e aviso se faltar alguma coisa.',
  }];
}

// =============================================================================
// Detector 7: PROPRIA sem code do edital (vai usar COMPOSIC_<item>)
// =============================================================================
function detectarPropriaSemCodigo(ctx: ContextoAnalise): Diagnostico[] {
  if (ctx.licitacao.orcafascio_orcamento_base_id) return []; // só ajuda antes do cadastro
  const semCode = ctx.servicos.filter(
    (s) => s.fonte === 'PROPRIA' && (!s.codigo || s.codigo.trim() === ''),
  );
  if (semCode.length === 0) return [];
  return [{
    tipo: 'propria_sem_codigo',
    severidade: 'info',
    titulo: `${semCode.length} composição(ões) do órgão sem código`,
    mensagem: 'Vou dar um código com o número do item para elas no Orçafascio.',
    sugestao: 'Se o edital tiver um código para elas (ex.: "COMP 09"), informe na revisão da extração.',
    contexto: { exemplos: semCode.slice(0, 5).map((s) => s.item_codigo) },
  }];
}

// =============================================================================
// Detector 8: items reclassificados (SINAPI -ADAP virou PROPRIA)
// =============================================================================
function detectarReclassificados(ctx: ContextoAnalise): Diagnostico[] {
  // Esta detecção precisa que `servicos` tenha metadata exposto. Como não
  // temos isso no contexto atual, deixa pra extensão futura. Por enquanto,
  // detectamos códigos com padrões suspeitos diretamente.
  const suspeitos = ctx.servicos.filter((s) => {
    if (!s.codigo) return false;
    const c = s.codigo.toUpperCase();
    if (s.fonte === 'PROPRIA') return false;
    return (
      /[\s-]ADAPT?(?:AD[OA])?\s*$|^ADAPTAD[OA]\s|\sADAP\s|-A$/i.test(c) ||
      /^COMPOSI[CÇ][ÃA]O\s*[\d_-]+/i.test(c)
    );
  });
  if (suspeitos.length === 0) return [];
  return [{
    tipo: 'codes_adaptados_nao_reclassificados',
    severidade: 'erro',
    titulo: `${suspeitos.length} item(ns) adaptado(s) pelo órgão marcados como tabela pública`,
    mensagem:
      'São composições que o órgão adaptou (ex.: "-ADAP", "COMPOSIÇÃO 05"). Não existem na tabela pública ' +
      'e ficariam com preço zero.',
    sugestao: 'Vou cadastrá-las como composições do órgão, com o preço do edital.',
    contexto: {
      exemplos: suspeitos.slice(0, 5).map((s) => ({
        item: s.item_codigo,
        fonte: s.fonte,
        codigo: s.codigo,
        descricao: s.descricao.slice(0, 60),
      })),
    },
  }];
}

// =============================================================================
// Detector 9: serviços sem fonte/código (planilha anexa faltando)
// =============================================================================
function detectarServicosSemFonte(ctx: ContextoAnalise): Diagnostico[] {
  const semFonte = ctx.servicos.filter((s) => !s.fonte || !s.codigo);
  if (semFonte.length === 0) return [];
  return [{
    tipo: 'servicos_sem_fonte',
    severidade: 'erro',
    titulo: `${semFonte.length} serviço(s) sem tabela de preço nem código`,
    mensagem: 'O edital não diz de onde vem o preço desses serviços.',
    sugestao: 'Vou cadastrá-los com o preço do edital, como item fechado. Se houver anexo com o detalhamento, envie que eu leio.',
    contexto: {
      exemplos: semFonte.slice(0, 5).map((s) => ({
        item: s.item_codigo,
        descricao: s.descricao.slice(0, 60),
      })),
    },
  }];
}

// =============================================================================
// Detector 10: orçamento Orçafascio muito abaixo do total extraído
// =============================================================================
// Quando o cadastramento gera composições em branco (sub-itens faltando) ou
// codes que falham, o total do orçamento no Orçafascio fica MUITO abaixo do
// total extraído da planilha do edital. Cláudio detecta o gap e oferece
// "forçar total" via ajustarValor — fix pragmático enquanto a re-extração
// completa não roda.
function detectarOrcamentoAbaixoDoEdital(ctx: ContextoAnalise): Diagnostico[] {
  // REATIVADO (set/2026) A PEDIDO EXPLÍCITO DO CLIENTE, CIENTE DO RISCO:
  // entre jun/2026 e set/2026 esse detector ficou sem acao_acionavel porque
  // "Forçar total" chama ajustarValor, que já CORROMPEU orçamentos reais
  // (SEFIR 02, SEINFRA, SEGOV — budget vira 500 ao abrir depois da chamada).
  // Causa raiz nunca identificada (é bug do backend do Orçafascio, fora do
  // nosso controle) — nem a versão "simples" (só POST passo_2) se provou
  // livre do problema depois. O usuário foi avisado do histórico completo
  // (3 incidentes documentados, sem correção conhecida) e pediu reativação
  // mesmo assim, pra rodar sem clique manual dentro de "IA corrige TUDO".
  //
  // Se isso corromper outro orçamento: o fix de emergência é o commit
  // 42f4d8d (revert: ajustarValor passo_1 + auto-ajuste no cadastro) — volta
  // a tirar o acao_acionavel daqui e deixar só o aviso manual de novo.
  if (!ctx.licitacao.orcafascio_orcamento_base_id) return [];
  if (ctx.orcafascio) return []; // substituído pela comparação real (detectarInicialAcimaDoOrgao)
  const totalExtraido = ctx.totalExtraidoServicos ?? 0;
  if (totalExtraido <= 0) return [];
  const temComposVazias = (ctx.composicoesVazias?.length ?? 0) > 0;
  if (!temComposVazias) return [];
  const moeda = (n: number) =>
    n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });
  return [{
    tipo: 'orcamento_abaixo_do_edital_manual',
    severidade: 'aviso',
    titulo: `O total no Orçafascio deveria ser ${moeda(totalExtraido)}`,
    mensagem:
      `${ctx.composicoesVazias?.length ?? 0} composição(ões) estão sem preço, então o total ficou abaixo do edital.`,
    sugestao: `Posso ajustar o total do Orçafascio para ${moeda(totalExtraido)}.`,
    acao_acionavel: {
      tipo: 'forcar_total_inline',
      params: { valor_alvo: totalExtraido },
      label: 'Ajustar o total',
    },
    contexto: { total_extraido: totalExtraido },
  }];
}

// =============================================================================
// Detector 11: divergências da conferência automática (2ª passada)
// =============================================================================
// Compara os itens extraídos contra o PDF de forma independente (rodou logo
// após a extração, na própria Edge Function). "invencao" e "item_faltando"
// são erro (mudam o valor do orçamento); "fora_de_ordem" e "descricao/valor
// divergente" são aviso (podem ser inofensivos, mas merecem checar).
function detectarDivergenciasConferencia(ctx: ContextoAnalise): Diagnostico[] {
  const conferencia = ctx.conferenciaResultado;
  if (conferencia?.erro) {
    return [{
      tipo: 'conferencia_falhou',
      severidade: 'aviso',
      titulo: 'Não consegui conferir a planilha com o PDF',
      mensagem: 'A leitura da planilha está feita, mas a segunda conferência contra o PDF não rodou.',
      sugestao: 'Vou tentar conferir de novo na próxima análise.',
    }];
  }
  const divergencias = conferencia?.divergencias ?? [];
  if (divergencias.length === 0) return [];

  const graves = divergencias.filter((d) => d.tipo === 'invencao' || d.tipo === 'item_faltando');
  // Só descrição/ordem diferentes não mudam valor: não vale um aviso. E, com o
  // orçamento já conferido contra o Orçafascio, só sobra o que é grave.
  const relevantes = divergencias.filter((d) => d.tipo !== 'descricao_divergente' && d.tipo !== 'fora_de_ordem');
  if (relevantes.length === 0) return [];
  if (ctx.orcafascio && graves.length === 0) return [];
  const severidade: Severidade = graves.length > 0 ? 'erro' : 'aviso';

  const porTipo = new Map<string, number>();
  for (const d of relevantes) porTipo.set(d.tipo, (porTipo.get(d.tipo) ?? 0) + 1);
  const breakdown = Array.from(porTipo.entries()).map(([t, n]) => `${t} (${n})`).join(', ');

  return [{
    tipo: 'divergencias_conferencia',
    severidade,
    titulo: `${relevantes.length} item(ns) da planilha não batem com o PDF`,
    mensagem:
      `Na conferência contra o PDF achei: ${breakdown.replace(/invencao/g, 'item que não está no PDF').replace(/item_faltando/g, 'item do PDF que faltou').replace(/valor_divergente/g, 'valor diferente')}.`,
    sugestao: 'Os itens estão listados abaixo. Confira na revisão da extração antes de cadastrar.',
    contexto: {
      itens_verificados: ctx.conferenciaResultado?.itens_verificados ?? null,
      divergencias: divergencias.slice(0, 15),
    },
  }];
}

// =============================================================================
// Detectores com o Orçafascio lido na hora (proposta inicial × órgão)
// =============================================================================
const brl = (n: number) => n.toLocaleString('pt-BR', { style: 'currency', currency: 'BRL' });

function detectarOrcafascioIlegivel(ctx: ContextoAnalise): Diagnostico[] {
  if (!ctx.licitacao.orcafascio_orcamento_base_id || ctx.orcafascio || !ctx.orcafascioErro) return [];
  return [{
    tipo: 'orcafascio_nao_lido',
    severidade: 'aviso',
    titulo: 'Não consegui abrir a proposta inicial no Orçafascio',
    mensagem: ctx.orcafascioErro,
    sugestao: 'Vou tentar de novo. Se o orçamento foi apagado no Orçafascio, cadastre de novo.',
    acao_acionavel: { tipo: 'reconferir_inicial', params: {}, label: '🔄 Conferir de novo' },
  }];
}

function detectarInicialAcimaDoOrgao(ctx: ContextoAnalise): Diagnostico[] {
  const o = ctx.orcafascio;
  if (!o) return [];
  if (!o.acima_do_orgao) {
    return [{
      tipo: 'inicial_dentro_do_orgao',
      severidade: 'sucesso',
      titulo: `Proposta inicial dentro do valor do órgão (${brl(o.total_inicial)} × ${brl(o.total_edital)})`,
      mensagem: 'Pode seguir para a proposta readequada.',
    }];
  }
  const top = o.itens_acima.slice(0, 5)
    .map((i) => `item ${i.item_codigo} (${i.pu_inicial != null ? brl(i.pu_inicial) : '—'} no Orçafascio, ` +
      `${i.pu_edital != null ? brl(i.pu_edital) : '—'} no órgão, ${brl(i.diferenca)} a mais)` +
      (i.qtd_edital != null && i.qtd_inicial != null && Math.abs(i.qtd_edital - i.qtd_inicial) > 0.0001
        ? ` — quantidade diferente: ${i.qtd_inicial} × ${i.qtd_edital}` : ''))
    .join('; ');
  return [{
    tipo: 'inicial_acima_do_orgao',
    severidade: 'erro',
    titulo: `A proposta inicial está ${brl(o.diferenca)} acima do valor do órgão`,
    mensagem:
      `No Orçafascio ela soma ${brl(o.total_inicial)}; o órgão aceita no máximo ${brl(o.total_edital)}. ` +
      `O que mais pesa: ${top}` + (o.itens_acima.length > 5 ? ` e mais ${o.itens_acima.length - 5} itens com centavos.` : '.'),
    sugestao:
      'Vou ajustar a proposta inicial no Orçafascio para ficar igual ou abaixo do valor do órgão, ' +
      'sem mexer na mão de obra. Depois atualizo a calculadora da readequada.',
    acao_acionavel: { tipo: 'ajustar_inicial_orgao', params: {}, label: '✅ Ajustar para o valor do órgão' },
    contexto: { itens_acima: o.itens_acima.slice(0, 30), total_inicial: o.total_inicial, total_edital: o.total_edital },
  }];
}

function detectarItensZerados(ctx: ContextoAnalise): Diagnostico[] {
  const z = ctx.orcafascio?.itens_zerados ?? [];
  if (z.length === 0) return [];
  return [{
    tipo: 'itens_zerados_orcafascio',
    severidade: 'erro',
    titulo: `${z.length} item(ns) estão com preço zero no Orçafascio`,
    mensagem: z.slice(0, 10).map((i) => `${i.item_codigo} ${i.codigo} ${i.descricao.slice(0, 60)}`).join('; ') +
      (z.length > 10 ? ` e mais ${z.length - 10}.` : '.'),
    // Nossos: ITEM_/FALLBACK_ (formato antigo) ou código terminado no ID da
    // licitação, "COMP.02-B8B5F8" (supabase/functions/_shared/codigo-proprio.ts).
    ...(z.some((i) => /^(ITEM_|FALLBACK_)|-[0-9A-F]{6}$/.test(i.codigo))
      ? {
        sugestao: 'Alguns são itens que eu mesmo incluí: vou gravar o preço do edital neles.',
        acao_acionavel: { tipo: 'completar_orcamento', params: {}, label: '🔧 Corrigir o preço' },
      }
      : {
        sugestao: 'A tabela de preços usada não tem preço para esses códigos. Eles precisam ser trocados no Orçafascio; depois eu confiro de novo.',
        acao_acionavel: { tipo: 'reconferir_inicial', params: {}, label: '🔄 Conferir de novo' },
      }),
    contexto: { itens: z.slice(0, 30) },
  }];
}

function detectarFaltandoNoOrcafascio(ctx: ContextoAnalise): Diagnostico[] {
  const f = ctx.orcafascio?.faltando_no_orcafascio ?? [];
  if (f.length === 0) return [];
  const soma = f.reduce((s, i) => s + i.total_edital, 0);
  return [{
    tipo: 'itens_faltando_orcafascio',
    severidade: 'erro',
    titulo: `${f.length} item(ns) do edital não entraram no Orçafascio (${brl(soma)})`,
    mensagem: f.slice(0, 10).map((i) => `${i.item_codigo} ${i.descricao.slice(0, 60)} (${brl(i.total_edital)})`).join('; ') +
      (f.length > 10 ? ` e mais ${f.length - 10}.` : '.'),
    sugestao: 'Vou incluir esses itens no Orçafascio com o preço do edital, no mesmo número de item.',
    acao_acionavel: { tipo: 'completar_orcamento', params: {}, label: '➕ Incluir os itens que faltam' },
    contexto: { itens: f.slice(0, 30) },
  }];
}

// =============================================================================
// Orchestrator
// =============================================================================
export const DETECTORES: Array<(ctx: ContextoAnalise) => Diagnostico[]> = [
  detectarOrcafascioIlegivel,
  detectarInicialAcimaDoOrgao,
  detectarItensZerados,
  detectarFaltandoNoOrcafascio,
  detectarCodesLegacy,
  detectarComposicoesVazias,
  detectarDataBaseGenerica,
  detectarCadastroIncompleto,
  detectarOrcamentoGrande,
  detectarPropriaSemCodigo,
  detectarReclassificados,
  detectarServicosSemFonte,
  detectarOrcamentoAbaixoDoEdital,
  detectarDivergenciasConferencia,
];

export function rodarAnalise(ctx: ContextoAnalise): Diagnostico[] {
  const todos: Diagnostico[] = [];
  for (const detector of DETECTORES) {
    try {
      todos.push(...detector(ctx));
    } catch (e) {
      // Detector individual quebrou — log e segue
      console.error('[agente] detector falhou:', e);
    }
  }
  return todos;
}
