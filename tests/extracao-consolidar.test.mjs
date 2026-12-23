// node --test --experimental-strip-types tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { consolidarBlocos, numero, stripCodeFences } from '../supabase/functions/extracao-edital/consolidar.ts';

const svc = (codigo, total, extra = {}) => ({ item_codigo: codigo, tipo: 'servico', descricao: `Serviço ${codigo}`, quantidade: 1, preco_unitario_com_bdi: total, preco_total: total, fonte: 'SINAPI', codigo: '1000', ...extra });
const grp = (codigo, total) => ({ item_codigo: codigo, tipo: 'grupo', descricao: `Grupo ${codigo}`, preco_total: total });

test('caso Igarapé: grupo 2.2 cortado é marcado como incompleto', () => {
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 6, cabecalho: { bdi_percentual: 28.77 },
      itens: [grp('1', 300), svc('1.1', 100), svc('1.2', 200), grp('2', 21384025.68), grp('2.2', 21384025.68), svc('2.2.1', 2434731.56)] },
  ]);
  assert.equal(r.validacao.incompleta, true);
  const g = r.validacao.grupos_divergentes.find((x) => x.item_codigo === '2.2');
  assert.ok(g);
  assert.equal(Math.round(g.diferenca * 100), Math.round((21384025.68 - 2434731.56) * 100));
});

test('blocos juntam na ordem das páginas e total bate com o edital', () => {
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 7, pagina_fim: 12, itens: [svc('1.2', 200)], cabecalho: { valor_total_com_bdi: '300,00' } },
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 6, itens: [grp('1', 300), svc('1.1', 100)] },
  ]);
  assert.deepEqual(r.itens.map((i) => i.item_codigo), ['1', '1.1', '1.2']);
  assert.equal(r.validacao.total_servicos, 300);
  assert.equal(r.validacao.incompleta, false);
});

test('repetição na virada de bloco é removida; numeração que reinicia é preservada', () => {
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 2, itens: [svc('1.1', 10), svc('1.2', 20)] },
    { arquivo_ordem: 1, pagina_inicio: 3, pagina_fim: 4, itens: [svc('1.2', 20), svc('1.3', 30)] },
    { arquivo_ordem: 1, pagina_inicio: 9, pagina_fim: 9, itens: [svc('1.1', 99, { descricao: 'Outra etapa' })] },
  ]);
  // a numeração reinicia com conteúdo diferente: dois lotes, numeração continua única
  assert.deepEqual(r.itens.map((i) => i.item_codigo), ['1', '1.1.1', '1.1.2', '1.1.3', '2', '2.1.1']);
  assert.equal(r.validacao.total_servicos, 159);
  assert.equal(r.validacao.itens_duplicados_removidos, 1);
});

test('composição própria detalhada em outra página é ligada pelo código, com classe e fonte normalizadas', () => {
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 1, itens: [svc('3.1', 50, { fonte: 'Própria', codigo: 'COMP 05' })] },
    { arquivo_ordem: 1, pagina_inicio: 40, pagina_fim: 40, itens: [], composicoes: [{ codigo: 'COMP-05', itens: [
      { classe: 'Mão de obra', fonte: 'SINAPI', descricao: 'SERVENTE COM ENCARGOS', unidade: 'h', coeficiente: '0,5', preco_unitario: 20 },
      { classe: 'material', fonte: 'DER-MG', descricao: 'AREIA', unidade: 'm3', coeficiente: 0.1, preco_unitario: 100 },
    ] }] },
  ]);
  const it = r.itens[0];
  assert.equal(it.fonte, 'PROPRIA');
  assert.equal(it.subitens.length, 2);
  assert.equal(it.subitens[0].classe, 'MAO_DE_OBRA');
  assert.equal(it.subitens[0].coeficiente, 0.5);
  assert.equal(it.subitens[1].fonte, 'OUTRA');
  assert.equal(r.validacao.proprias_sem_detalhe.length, 0);
});

test('fonte desconhecida vira OUTRA com o original guardado', () => {
  const r = consolidarBlocos([{ arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 1, itens: [svc('1', 10, { fonte: 'SMOP INFRA' }), svc('2', 10, { fonte: 'DER-MG' })] }]);
  assert.equal(r.itens[0].fonte, 'SMOP');
  assert.equal(r.itens[1].fonte, 'OUTRA');
  assert.equal(r.itens[1].metadata.fonte_original, 'DER-MG');
});

test('números em formato brasileiro e cercas de código', () => {
  assert.equal(numero('1.234.567,89'), 1234567.89);
  assert.equal(numero('R$ 12,5'), 12.5);
  assert.equal(numero('1234.5'), 1234.5);
  assert.equal(numero('abc'), null);
  assert.equal(stripCodeFences('```json\n{"a":1}\n```'), '{"a":1}');
  assert.equal(stripCodeFences('```json\n{"a":1'), '{"a":1');
  assert.equal(stripCodeFences('{"a":1}'), '{"a":1}');
});

test('regras de fonte/classe: cópia do frontend idêntica à da Edge Function', async () => {
  const { readFile } = await import('node:fs/promises');
  const a = await readFile(new URL('../supabase/functions/_shared/fonte.ts', import.meta.url), 'utf8');
  const b = await readFile(new URL('../frontend/src/lib/fonte.ts', import.meta.url), 'utf8');
  assert.equal(b, a);
});

test('caso Várzea: planilha repetida no PDF — fica a cópia com preço, saem quantitativos, cronograma e cópia sem BDI', () => {
  const s = (codigo, total, qtd, extra = {}) =>
    ({ item_codigo: codigo, tipo: 'servico', descricao: `Demolição ${codigo}`, quantidade: qtd, preco_total: total, codigo: '97622', ...extra });
  const r = consolidarBlocos([
    // 91–96: planilha de quantitativos (sem preço), começa no meio (1.1.5)
    { arquivo_ordem: 1, pagina_inicio: 91, pagina_fim: 96, itens: [s('1.1.5', null, 9.07), s('1.2.1', null, 10.69)] },
    // 103–108: planilha com preço (a de verdade)
    { arquivo_ordem: 1, pagina_inicio: 103, pagina_fim: 108,
      cabecalho: { bases_utilizadas: ['SINAPI', 'ORSE'], valor_total_com_bdi: 300 },
      itens: [grp('1', 300), grp('1.1', 100), s('1.1.5', 100, 9.07), grp('1.2', 200), s('1.2.1', 200, 10.69)] },
    // 115–120: cronograma (só grupos)
    { arquivo_ordem: 1, pagina_inicio: 115, pagina_fim: 120, itens: [grp('1', 300), grp('1.1', 100), grp('1.2', 200)] },
    // 265–270: mesma planilha sem BDI (mesmos serviços e quantidades, outros preços)
    { arquivo_ordem: 1, pagina_inicio: 265, pagina_fim: 270, itens: [s('1.1.5', 81.38, 9.07), s('1.2.1', 162.76, 10.69)] },
  ]);
  assert.deepEqual(r.itens.map((i) => i.item_codigo), ['1', '1.1', '1.1.5', '1.2', '1.2.1']);
  assert.equal(r.validacao.total_servicos, 300);
  assert.equal(r.validacao.incompleta, false);
  assert.ok(r.avisos.some((a) => a.includes('mais de uma vez') && a.includes('103–108')));
  // Sem fonte na linha + código numérico + edital com SINAPI → SINAPI
  assert.ok(r.itens.filter((i) => i.tipo_linha === 'servico').every((i) => i.fonte === 'SINAPI'));
});

test('lotes de obras diferentes com numeração reiniciada são mantidos', () => {
  const s = (codigo, total, qtd) => ({ item_codigo: codigo, tipo: 'servico', descricao: 'Patrolamento', quantidade: qtd, preco_total: total, fonte: 'SICRO3', codigo: '4011209' });
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 2, itens: [grp('1', 100), s('1.1', 100, 1200)] },
    { arquivo_ordem: 1, pagina_inicio: 3, pagina_fim: 4, itens: [grp('1', 300), s('1.1', 300, 3600)] },
  ]);
  assert.equal(r.itens.filter((i) => i.tipo_linha === 'servico').length, 2);
  assert.equal(r.validacao.total_servicos, 400);
});

test('composição do SINAPI detalhada no anexo continua SINAPI; código próprio vira PROPRIA', () => {
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 6, cabecalho: { bases_utilizadas: ['SINAPI'] },
      itens: [
        { item_codigo: '1.1', tipo: 'servico', descricao: 'Alvenaria', quantidade: 2, preco_total: 20, codigo: '103330' },
        { item_codigo: '1.2', tipo: 'servico', descricao: 'Ducha', quantidade: 1, preco_total: 30, codigo: 'C1151_ADAP' },
      ],
      composicoes: [
        { codigo: '103330', itens: [{ classe: 'MATERIAL', descricao: 'Bloco', coeficiente: 12.5 }] },
        { codigo: 'C1151_ADAP', itens: [{ classe: 'MATERIAL', descricao: 'Ducha', coeficiente: 1 }] },
      ] },
  ]);
  const [a, b] = r.itens;
  assert.equal(a.fonte, 'SINAPI');
  assert.equal(a.subitens.length, 0);
  assert.equal(b.fonte, 'PROPRIA');
  assert.equal(b.subitens.length, 1);
});

test('caso Batalha: resumo + sub-orçamentos detalhados viram uma árvore só, com multiplicador', () => {
  const sv = (codigo, desc, qtd, pu, extra = {}) =>
    ({ item_codigo: codigo, tipo: 'servico', descricao: desc, quantidade: qtd, preco_unitario_com_bdi: pu, preco_total: Math.round(qtd * pu * 100) / 100, ...extra });
  const r = consolidarBlocos([
    { arquivo_ordem: 1, pagina_inicio: 1, pagina_fim: 6,
      cabecalho: { bases_utilizadas: ['SINAPI'], valor_total_com_bdi: 1300 },
      itens: [
        // resumo
        sv('1.0', 'PLACA DA OBRA', 1, 100, { codigo: 'COMPOSIÇÃO 01', fonte: 'PROPRIA' }),
        sv('2.0', 'CONSTRUÇÃO DE QUADRA', 1, 1200, { codigo: 'Planilha em Anexo', fonte: 'Planilha em Anexo' }),
        // detalhamento da quadra (1.0 …), com a arquibancada (2 UN) dentro
        grp('1.0', 400), sv('1.1', 'Limpeza', 100, 4, { codigo: '98525' }),
        grp('2.0', 800), sv('2.1', 'Alambrado', 1, 600, { codigo: '102362' }), sv('2.2', 'Construção de arquibancada', 2, 100, { codigo: 'Planilha em Anexo', fonte: 'Planilha em Anexo' }),
      ] },
    { arquivo_ordem: 1, pagina_inicio: 7, pagina_fim: 12,
      // detalhamento de UMA arquibancada
      itens: [grp('1.0', 100), sv('1.1', 'Escavação manual', 10, 6, { codigo: '93358' }), sv('1.2', 'Alvenaria', 2, 20, { codigo: '103335' })] },
  ]);
  const cod = r.itens.map((i) => i.item_codigo);
  assert.deepEqual(cod, ['1', '2', '2.1', '2.1.1', '2.2', '2.2.1', '2.2.2', '2.2.2.1', '2.2.2.1.1', '2.2.2.1.2']);
  const porCodigo = Object.fromEntries(r.itens.map((i) => [i.item_codigo, i]));
  assert.equal(porCodigo['2'].tipo_linha, 'grupo');
  assert.equal(porCodigo['2.2.2'].tipo_linha, 'grupo');
  assert.equal(porCodigo['2.2.2.1.1'].quantidade, 20); // 10 × 2 arquibancadas
  assert.equal(r.validacao.total_servicos, 1300);
  assert.equal(r.validacao.incompleta, false);
  assert.equal(porCodigo['2.1.1'].fonte, 'SINAPI');
  assert.equal(porCodigo['2'].codigo, null);
  assert.equal(porCodigo['2'].metadata.codigo_original, 'Planilha em Anexo');
});
