// node --test --experimental-strip-types tests/*.test.mjs
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { lerFormulario, definirCampo, precoBR, lerPrecoBR } from '../supabase/functions/_shared/formulario-html.ts';

// Trecho real de /v2023/orc/orcamentos/{id}/ajustar_valor_passo_1 (23/12/2026).
const PASSO1 = `<form action="/v2023/orc/orcamentos/6b292ec8e7c0d34e7d4e73b9/ajustar_valor_passo_2" accept-charset="UTF-8" method="post"><input name="utf8" type="hidden" value="&#x2713;" /><input type="hidden" name="authenticity_token" value="TOK==" /><div class="wizard tabbedwizard"><input type="radio" name="type" id="type_1" value="1" class="adjust-orc-price" /> Preços e coeficientes<input type="radio" name="type" id="type_2" value="2" class="adjust-orc-price" /> Somente Coeficientes<input type="radio" name="type" id="type_3" value="3" class="adjust-orc-price" checked="checked" /> Somente Preços<input type="radio" name="type" id="type_4" value="4" class="adjust-orc-price" /> Ajuste RDC<input type="radio" name="report_pct" id="report_pct_true" value="true" checked="checked" /> Em porcentagem<input type="radio" name="report_pct" id="report_pct_false" value="false" /> Valores absolutos<input type="text" name="final_price" id="final_price" value="1.975.068,36" class="input-block-level mask-preco" /><input type="radio" name="discount" id="discount_true" value="true" checked="checked" /> Descontar X%<input type="radio" name="discount" id="discount_false" value="false" /> Acrescentar X%<input type="text" name="pct" id="pct" value="" class="input-block-level mask-preco" /><div class="pull-right" id="total">1.975.068,36</div><input type="submit" name="commit" value="Próximo &gt;&gt;" class="btn btn-primary pull-right" data-disable-with="Aguarde..." /><a class="btn btn-primary" href="/orc/orcamentos/6b292ec8e7c0d34e7d4e73b9">Cancelar</a></div></form>`;

test('formulário do Ajustar valor: campos que o navegador envia', () => {
  const f = lerFormulario(`<html><form action="/busca"></form>${PASSO1}</html>`, 'ajustar_valor_passo');
  assert.ok(f);
  assert.equal(f.action, '/v2023/orc/orcamentos/6b292ec8e7c0d34e7d4e73b9/ajustar_valor_passo_2');
  assert.equal(f.method, 'post');
  assert.deepEqual(f.campos, [
    ['utf8', '✓'], ['authenticity_token', 'TOK=='], ['type', '3'], ['report_pct', 'true'],
    ['final_price', '1.975.068,36'], ['discount', 'true'], ['pct', ''], ['commit', 'Próximo >>'],
  ]);
  assert.deepEqual(f.botoes, ['Próximo >>']);
  definirCampo(f, 'report_pct', 'false');
  definirCampo(f, 'final_price', precoBR(1500000.5));
  assert.deepEqual(f.campos.find(([n]) => n === 'final_price'), ['final_price', '1.500.000,50']);
  assert.deepEqual(f.campos.find(([n]) => n === 'report_pct'), ['report_pct', 'false']);
});

test('select, checkbox marcado/desmarcado, textarea e disabled', () => {
  const f = lerFormulario(`<form action="/x" method="post"><select name="s"><option value="a">A</option><option value="b" selected>B</option></select>
    <input type="checkbox" name="mo[]" value="1" checked><input type="checkbox" name="mo[]" value="2"><input type="checkbox" name="mo[]" value="3" checked="checked">
    <textarea name="obs">linha &amp; outra</textarea><input name="off" value="x" disabled><button type="submit" name="go" value="1">Salvar ajuste</button></form>`);
  assert.deepEqual(f.campos, [['s', 'b'], ['mo[]', '1'], ['mo[]', '3'], ['obs', 'linha & outra'], ['go', '1']]);
  assert.deepEqual(f.botoes, ['Salvar ajuste']);
});

test('preço no formato do Orçafascio', () => {
  assert.equal(precoBR(1975068.36), '1.975.068,36');
  assert.equal(precoBR(478100), '478.100,00');
  assert.equal(precoBR(0.5), '0,50');
  assert.equal(lerPrecoBR('R$ 1.975.068,36'), 1975068.36);
});
