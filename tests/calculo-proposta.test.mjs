// Testes do cálculo único da proposta. Rodar: node --test --experimental-strip-types tests/
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import {
  calcularPropostaItens, celulaCsv, ehMaoDeObra, paraDecimal,
} from '../supabase/functions/_shared/calculo-proposta.ts';

const item = (o) => ({ fonte: null, quantidade: 1, pu_sem_bdi: 0, ...o });

test('T8: truncamento em 2 casas (qtd 3,333 × PU 10,005, BDI 22,12%)', () => {
  const r = calcularPropostaItens(
    [item({ quantidade: 3.333, pu_sem_bdi: 10.005 })],
    { bdiPercentual: 22.12, descontoPercentual: 1 },
  );
  assert.equal(r.itens[0].pu_edital_com_bdi, 12.21);
  assert.equal(r.itens[0].total_edital, 40.69);
});

test('T11: desconto não incide sobre MO (PU 100, MO 40, desc 10% → 94,00)', () => {
  const r = calcularPropostaItens([item({
    fonte: 'PROPRIA', pu_sem_bdi: 100,
    subitens: [
      { classe: 'MAO_DE_OBRA', coeficiente: 1, preco_unitario: 40 },
      { classe: 'MATERIAL', coeficiente: 1, preco_unitario: 60 },
    ],
  })], { bdiPercentual: 0, descontoPercentual: 10 });
  assert.equal(r.itens[0].pu_proposta_sem_bdi, 94);
  assert.equal(r.itens[0].metodo_mo, 'exato_propria');
  assert.equal(r.requer_aceite_mo_estimada, false);
});

test('soma em centavos sem erro de ponto flutuante (1000 × 0,10)', () => {
  const itens = Array.from({ length: 1000 }, () => item({ pu_sem_bdi: 0.1 }));
  const r = calcularPropostaItens(itens, { bdiPercentual: 0, descontoPercentual: 50 });
  assert.equal(r.total_edital, 100);
  assert.equal(r.total_proposta, 50);
});

test('proposta nunca passa do edital, item a item e no total', () => {
  const r = calcularPropostaItens([
    item({ quantidade: 7.77, pu_sem_bdi: 13.37, pu_com_bdi: 16.0 }),
    item({ fonte: 'SINAPI', quantidade: 2, pu_sem_bdi: 999.99 }),
  ], { bdiPercentual: 28.77, descontoPercentual: 0.01 });
  for (const it of r.itens) assert.ok(it.pu_proposta_com_bdi <= it.pu_edital_com_bdi);
  assert.ok(r.total_proposta <= r.total_edital);
});

test('PU com BDI publicado no edital prevalece sobre o calculado', () => {
  const r = calcularPropostaItens(
    [item({ quantidade: 10, pu_sem_bdi: 100, pu_com_bdi: 128.76 })],
    { bdiPercentual: 28.77, descontoPercentual: 5 },
  );
  assert.equal(r.itens[0].pu_edital_com_bdi, 128.76);
  assert.equal(r.itens[0].total_edital, 1287.6);
});

test('MO estimada por banco exige aceite explícito', () => {
  const r = calcularPropostaItens(
    [item({ fonte: 'SINAPI', pu_sem_bdi: 100 })],
    { bdiPercentual: 0, descontoPercentual: 10 },
  );
  assert.equal(r.requer_aceite_mo_estimada, true);
  // 27% MO: 100 − 73 × 0,10 = 92,70
  assert.equal(r.itens[0].pu_proposta_sem_bdi, 92.7);
});

test('modo arredondar difere de truncar', () => {
  const opts = { bdiPercentual: 22.12, descontoPercentual: 1 };
  const t = calcularPropostaItens([item({ pu_sem_bdi: 10.0075 })], opts);
  const a = calcularPropostaItens([item({ pu_sem_bdi: 10.0075 })], { ...opts, modo: 'arredondar' });
  assert.equal(t.itens[0].pu_edital_com_bdi, 12.22); // 12,22116
  assert.equal(a.itens[0].pu_edital_com_bdi, 12.22);
  const t2 = calcularPropostaItens([item({ pu_sem_bdi: 10.01 })], opts); // 12,224212
  assert.equal(t2.itens[0].pu_edital_com_bdi, 12.22);
  const a2 = calcularPropostaItens([item({ pu_sem_bdi: 10.015 })], { ...opts, modo: 'arredondar' }); // 12,230318
  assert.equal(a2.itens[0].pu_edital_com_bdi, 12.23);
  const t3 = calcularPropostaItens([item({ pu_sem_bdi: 10.0199 })], opts); // 12,23630...
  assert.equal(t3.itens[0].pu_edital_com_bdi, 12.23);
  const a3 = calcularPropostaItens([item({ pu_sem_bdi: 10.0199 })], { ...opts, modo: 'arredondar' });
  assert.equal(a3.itens[0].pu_edital_com_bdi, 12.24);
});

test('valida desconto e BDI', () => {
  assert.throws(() => calcularPropostaItens([], { bdiPercentual: 20, descontoPercentual: 0 }));
  assert.throws(() => calcularPropostaItens([], { bdiPercentual: 20, descontoPercentual: 100 }));
  assert.throws(() => calcularPropostaItens([], { bdiPercentual: -1, descontoPercentual: 5 }));
  assert.throws(() => paraDecimal('1e5'));
});

test('subitem de MO pela heurística "com encargos" em hora', () => {
  assert.equal(ehMaoDeObra({ unidade: 'H', descricao: 'SERVENTE COM ENCARGOS COMPLEMENTARES', coeficiente: 1, preco_unitario: 1 }), true);
  assert.equal(ehMaoDeObra({ unidade: 'CHP', descricao: 'ROLO COMPACTADOR', coeficiente: 1, preco_unitario: 1 }), false);
  assert.equal(ehMaoDeObra({ classe: 'MATERIAL', unidade: 'H', descricao: 'X COM ENCARGOS', coeficiente: 1, preco_unitario: 1 }), false);
});

test('CSV escapa fórmulas mas preserva números negativos', () => {
  assert.equal(celulaCsv('=HYPERLINK("x")'), `"'=HYPERLINK(""x"")"`);
  assert.equal(celulaCsv('-12,5'), '-12,5');
  assert.equal(celulaCsv('@SUM(A1)'), "'@SUM(A1)");
});

test('cópia do frontend é idêntica à fonte única', () => {
  const a = readFileSync(new URL('../supabase/functions/_shared/calculo-proposta.ts', import.meta.url), 'utf8');
  const b = readFileSync(new URL('../frontend/src/lib/calculo-proposta.ts', import.meta.url), 'utf8');
  assert.equal(b, a);
});

test('item só com PU com BDI: PU sem BDI sai de com ÷ (1+BDI), não vira zero (TESTE BATALHA)', async () => {
  const { calcularPropostaItens } = await import('../supabase/functions/_shared/calculo-proposta.ts');
  const r = calcularPropostaItens([
    { item_codigo: '1', fonte: 'SINAPI', quantidade: 816.99, pu_sem_bdi: null, pu_com_bdi: 0.81 },
    { item_codigo: '2', fonte: 'SINAPI', quantidade: 52.23, pu_sem_bdi: null, pu_com_bdi: 1196.01 },
  ], { bdiPercentual: 25.03, descontoPercentual: 5 });
  assert.equal(r.total_edital, 661.76 + 62467.60);
  // desconto de 5% só sobre o que não é mão de obra (SINAPI estimado em 27%): ~3,65% no total
  assert.ok(r.total_proposta > r.total_edital * 0.95 && r.total_proposta < r.total_edital * 0.98, String(r.total_proposta));
});

test('desconto linear (edital exige, Ajuste RDC): 5% sobre o preço inteiro, MO inclusive', () => {
  const itens = [
    { item_codigo: '1', fonte: 'SINAPI', quantidade: 10, pu_sem_bdi: 100 },
    { item_codigo: '2', fonte: 'PROPRIA', quantidade: 2, pu_sem_bdi: 50,
      subitens: [{ classe: 'MAO_DE_OBRA', unidade: 'H', descricao: 'PEDREIRO', coeficiente: 1, preco_unitario: 30 }] },
  ];
  const padrao = calcularPropostaItens(itens, { bdiPercentual: 25, descontoPercentual: 5 });
  const linear = calcularPropostaItens(itens, { bdiPercentual: 25, descontoPercentual: 5, descontoLinear: true });
  // padrão: a MO fica igual, o desconto efetivo fica abaixo de 5% e pede aceite da MO estimada
  assert.ok(padrao.desconto_efetivo_global_pct < 5);
  assert.equal(padrao.requer_aceite_mo_estimada, true);
  // linear: 5% em tudo, sem MO estimada a aceitar
  assert.equal(linear.total_edital, 1375);
  // 95,00 × 1,25 × 10 = 1187,50; 47,50 × 1,25 = 59,375 → truncado 59,37 × 2 = 118,74
  assert.equal(linear.total_proposta, 1306.24);
  assert.ok(Math.abs(linear.desconto_efetivo_global_pct - 5) < 0.01);
  assert.equal(linear.requer_aceite_mo_estimada, false);
  assert.ok(linear.itens.every((i) => i.mo_unitario === 0));
});
