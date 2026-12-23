// node --test --experimental-strip-types tests/*.test.mjs
// Bateria em massa: 5.000 planilhas geradas com os formatos de PDF já vistos
// (cópias de quantitativos, cronograma, cópia sem BDI, resumo + sub-orçamentos
// com multiplicador e aninhados, "Planilha em Anexo", lotes, etapas "1.0",
// fonte faltando, repetição na virada de página). Para rodar 100 mil:
//   node --experimental-strip-types tests/bateria-consolidacao.mjs 100000 500000
import { test } from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { consolidarBlocos } from '../supabase/functions/extracao-edital/consolidar.ts';
import { gerarCaso } from './gerador-planilhas.mjs';
import { conferir } from './bateria-consolidacao.mjs';

test('bateria: 5.000 planilhas geradas fecham com o gabarito', () => {
  const falhas = [];
  for (let s = 1; s <= 5000; s++) {
    const caso = gerarCaso(s);
    const { erros } = conferir(caso);
    if (erros.length) falhas.push(`seed ${s} {${caso.cenario.join(',')}}: ${erros.join('; ')}`);
  }
  assert.deepEqual(falhas, []);
});

test('TESTE BATALHA (linhas reais, formato do Gemini): fecha em R$ 478.100,00', () => {
  const linhas = JSON.parse(readFileSync(new URL('./fixtures-batalha-linhas.json', import.meta.url), 'utf8'));
  const blocos = {};
  for (const [b, cod, tipo, codigo, fonte, q, pu, tot] of linhas) {
    (blocos[b] ??= []).push({ item_codigo: cod, tipo, codigo, fonte, descricao: `${cod} ${codigo ?? ''}`, quantidade: q,
      // bloco 7-12 (arquibancada): o Gemini pôs o PU na coluna "sem BDI" (117,02 = tot ÷ qtd)
      ...(b === '1-6' ? { preco_unitario_com_bdi: pu } : { preco_unitario_sem_bdi: pu ?? (q ? Math.round((tot / q) * 100) / 100 : null) }), preco_total: tot });
  }
  const r = consolidarBlocos(Object.entries(blocos).map(([b, itens]) => {
    const [i, f] = b.split('-').map(Number);
    return { arquivo_ordem: 1, pagina_inicio: i, pagina_fim: f, itens,
      cabecalho: i === 1 ? { bases_utilizadas: ['SINAPI', 'ORSE'], valor_total_com_bdi: 478100 } : {} };
  }));
  assert.equal(r.validacao.total_servicos, 478100);
  assert.equal(r.validacao.incompleta, false);
  const cod = Object.fromEntries(r.itens.map((i) => [i.item_codigo, i]));
  assert.equal(cod['3'].tipo_linha, 'grupo');          // quadra
  assert.equal(cod['3.9.4'].tipo_linha, 'grupo');      // arquibancada × 2
  assert.equal(cod['3.9.4.1.1'].quantidade, 17.96);   // 8,98 × 2
  assert.ok(r.itens.every((i) => /^\d+(\.\d+)*$/.test(i.item_codigo)));
  // arquibancada: preços na base com BDI, como a linha do resumo
  const arq = r.itens.filter((i) => i.item_codigo.startsWith('3.9.4.') && i.tipo_linha === 'servico');
  assert.equal(arq.length, 23);
  assert.ok(arq.every((i) => i.preco_unitario_com_bdi != null && i.preco_unitario_sem_bdi == null));
  assert.equal(cod['3.9.4.1.1'].preco_unitario_com_bdi, 117.02);
  // 3.5.1 Iluminação "Planilha anexa": valor fechado, vira própria com código único
  assert.equal(cod['3.5.1'].fonte, 'PROPRIA');
  assert.equal(cod['3.5.1'].codigo, 'VF 3.5.1');
  assert.equal(cod['3.5.1'].metadata.valor_fechado, true);
  assert.equal(cod['3.5.1'].preco_total, 27220.5);
});
