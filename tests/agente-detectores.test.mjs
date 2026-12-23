// Agente da tela: com o Orçafascio lido na hora, os diagnósticos dizem o que
// está de fato lá (Batalha, 23/12/2026) e somem os avisos que não ajudavam.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { rodarAnalise } from '../frontend/src/lib/agente/detectores.ts';

const base = {
  licitacao: { id: 'x', status: 'fase1_concluida', titulo: 'TESTE BATALHA', orcafascio_orcamento_base_id: '6b2bedf3cd62743c9d4e62b2', cadastro_resumo: { warnings: [] } },
  cabecalho: { uf: 'PI', bases_utilizadas: ['SINAPI', 'ORSE'], data_base_descricao: '' },
  servicos: [{ item_codigo: '3.1.3', descricao: 'Locação', fonte: 'PROPRIA', codigo: 'COMP 03', orcafascio_composition_id: 'a' }],
  codesPendentes: Array.from({ length: 27 }, (_, i) => ({ fonte_original: 'SINAPI', codigo_original: String(i), descricao: null })),
  composicoesVazias: [{ item_codigo: '3.5.1', codigo: 'VF', descricao: 'Iluminação' }],
  totalExtraidoServicos: 478100,
  conferenciaResultado: { itens_verificados: 53, divergencias: Array.from({ length: 7 }, () => ({ tipo: 'descricao_divergente' })) },
};

test('sem Orçafascio lido: continua avisando o que a extração sugere', () => {
  const tipos = rodarAnalise(base).map((d) => d.tipo);
  assert.ok(tipos.includes('codes_descontinuados'));
  assert.ok(!tipos.includes('divergencias_conferencia')); // só descrição diferente não é aviso
  assert.ok(!tipos.includes('banco_uf_fixa_conflito'));
});

test('com Orçafascio lido: mostra o que está acima do órgão e some o ruído', () => {
  const ds = rodarAnalise({
    ...base,
    orcafascio: {
      total_inicial: 478633.93, total_edital: 478100, diferenca: 533.93, acima_do_orgao: true,
      itens_acima: [{ item_codigo: '3.1.3', descricao: 'Locação da obra', pu_edital: 8.99, pu_inicial: 9.57, qtd_edital: 816.99, qtd_inicial: 816.99, diferenca: 473.85 }],
      itens_zerados: [], faltando_no_orcafascio: [],
    },
  });
  const tipos = ds.map((d) => d.tipo);
  assert.deepEqual(tipos, ['inicial_acima_do_orgao']);
  assert.equal(ds[0].acao_acionavel.tipo, 'ajustar_inicial_orgao'); // o agente resolve sozinho
  assert.match(ds[0].mensagem, /3\.1\.3/);
});

test('ajustado no Orçafascio: diz que pode seguir', () => {
  const ds = rodarAnalise({
    ...base,
    orcafascio: { total_inicial: 478099.9, total_edital: 478100, diferenca: -0.1, acima_do_orgao: false, itens_acima: [], itens_zerados: [], faltando_no_orcafascio: [] },
  });
  assert.deepEqual(ds.map((d) => d.tipo), ['inicial_dentro_do_orgao']);
  assert.equal(ds[0].severidade, 'sucesso');
});
