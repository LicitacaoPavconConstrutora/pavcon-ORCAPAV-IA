// Readequada calculada sobre a proposta inicial (orçamento base no Orçafascio).
// Fixture: lista_de_itens real do orçamento de teste 6b2bdbf3… (23/12/2026),
// cuja cópia com "Somente Preços" 5% fechou em R$ 97.021,97 no Orçafascio.
import { test } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import {
  calcularSobreInicial,
  descontoParaValor,
  lerOrcamentoInicial,
} from '../supabase/functions/_shared/proposta-sobre-inicial.ts';

const json = JSON.parse(fs.readFileSync(new URL('./fixtures/orcamento-inicial-teste.json', import.meta.url), 'utf8'));
const inicial = lerOrcamentoInicial(json);

test('lê a proposta inicial do Orçafascio', () => {
  assert.equal(inicial.itens.length, 12);
  assert.equal(inicial.total_com_bdi, 100753.4);
  assert.equal(inicial.mo_com_bdi, 25651.95);
  assert.deepEqual(inicial.itens.slice(0, 3).map((i) => i.item_codigo), ['1.1', '1.2', '1.3']);
});

test('5% Somente Preços: prévia a menos de 0,05% do que o Orçafascio fechou', () => {
  const r = calcularSobreInicial(inicial, 5);
  assert.ok(Math.abs(r.total_proposta - 97021.97) < 97021.97 * 0.0005, `prévia ${r.total_proposta}`);
  // MO fica igual: item só de MO quase não cai; insumo puro cai 5%
  const areia = r.itens.find((i) => i.item_codigo === '5.4');
  assert.equal(areia.pu_proposta_sem_bdi, 95.04); // igual ao Orçafascio
  assert.equal(r.descontavel_com_bdi, 75101.45);
});

test('desconto linear derruba o preço inteiro', () => {
  const r = calcularSobreInicial(inicial, 5, { linear: true });
  assert.ok(Math.abs(r.total_proposta - 100753.4 * 0.95) < 30);
  assert.equal(r.mo_com_bdi, 0);
});

test('chegar a um valor: percentual sobre a parte descontável', () => {
  const p = descontoParaValor(inicial, 97021.97);
  assert.ok(Math.abs(p - 4.9685) < 0.001, String(p));
  assert.equal(descontoParaValor(inicial, 200000), null);
  assert.equal(descontoParaValor(inicial, 1000), null); // exigiria mexer na MO
});

// Batalha (23/12/2026): proposta inicial 6b2bedf3… = R$ 478.633,93. A cópia
// ajustada no Orçafascio com 7,3315% sobre o que não é MO fechou em 452.961,99.
test('Batalha: prévia bate com o Orçafascio a menos de R$ 5', () => {
  const bat = lerOrcamentoInicial(JSON.parse(fs.readFileSync(new URL('./fixtures/orcamento-inicial-batalha.json', import.meta.url), 'utf8')));
  assert.equal(bat.itens.length, 53);
  assert.equal(bat.total_com_bdi, 478633.93);
  const p = ((478633.93 - 443542.84) / 478633.93) * 100;
  const r = calcularSobreInicial(bat, p);
  assert.ok(Math.abs(r.total_proposta - 452961.99) < 5, `prévia ${r.total_proposta}`);
  // iluminação (insumo próprio, sem MO) cai o percentual inteiro
  const ilum = r.itens.find((i) => i.item_codigo === '3.5.1');
  assert.equal(ilum.pu_proposta_sem_bdi, 20175.01);
});

test('Batalha: aponta item a item onde a proposta inicial passa do valor do órgão', async () => {
  const { compararComEdital } = await import('../supabase/functions/_shared/proposta-sobre-inicial.ts');
  const bat = lerOrcamentoInicial(JSON.parse(fs.readFileSync(new URL('./fixtures/orcamento-inicial-batalha.json', import.meta.url), 'utf8')));
  const edital = JSON.parse(fs.readFileSync(new URL('./fixtures/edital-batalha.json', import.meta.url), 'utf8'));
  const c = compararComEdital(bat, edital);
  assert.equal(c.total_edital, 478100);
  assert.equal(c.diferenca, 533.93);
  assert.equal(c.acima_do_orgao, true);
  assert.equal(c.itens[0].item_codigo, '3.1.3'); // Locação da obra: 9,57 × 8,99
  assert.equal(c.itens[0].diferenca, 473.85);
  assert.equal(c.itens[0].situacao, 'acima');
  const soma = Math.round(c.itens.reduce((s, i) => s + i.diferenca, 0) * 100) / 100;
  assert.equal(soma, 533.93);
});
