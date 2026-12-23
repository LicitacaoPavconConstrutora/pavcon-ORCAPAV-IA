// Bateria em massa da consolidação: node --experimental-strip-types tests/bateria-consolidacao.mjs [N] [seedInicial]
// Para cada caso gerado, confere contra o gabarito:
//  - total dos serviços = total verdadeiro (centavo);
//  - número de serviços = verdadeiro (nada somado duas vezes, nada perdido);
//  - numeração toda numérica e única (sem "#");
//  - serviço com código numérico tem fonte; código próprio é PROPRIA;
//  - extração não marcada como incompleta quando o total bate.
import { consolidarBlocos } from '../supabase/functions/extracao-edital/consolidar.ts';
import { gerarCaso } from './gerador-planilhas.mjs';

export function conferir(caso) {
  const r = consolidarBlocos(caso.blocos);
  const erros = [];
  const serv = r.itens.filter((i) => i.tipo_linha === 'servico');
  if (Math.abs(r.validacao.total_servicos - caso.gabarito.total) > 0.011) {
    erros.push(`total ${r.validacao.total_servicos.toFixed(2)} ≠ ${caso.gabarito.total.toFixed(2)}`);
  }
  if (serv.length !== caso.gabarito.servicos) erros.push(`serviços ${serv.length} ≠ ${caso.gabarito.servicos}`);
  const ruins = r.itens.filter((i) => !/^\d+(\.\d+)*$/.test(i.item_codigo));
  if (ruins.length) erros.push(`numeração inválida (${ruins.slice(0, 3).map((i) => i.item_codigo).join(', ')})`);
  const semFonte = serv.filter((i) => i.codigo && /^\d+$/.test(i.codigo) && !i.fonte);
  if (semFonte.length) erros.push(`${semFonte.length} serviço(s) numérico(s) sem fonte`);
  if (caso.temTotal && erros.length === 0 && r.validacao.incompleta) erros.push(`marcada incompleta: ${r.validacao.motivos.join(' | ')}`);
  // Lotes idênticos sem o total do edital: não há como distinguir de página
  // repetida. O certo é avisar com destaque — conta como acerto se avisou.
  const ambiguo = !caso.temTotal && caso.cenario.includes('lotes-iguais');
  if (ambiguo && erros.length && r.avisos.some((a) => a.includes('mesmos serviços e quantidades'))) return { erros: [], r, ambiguo: true };
  return { erros, r };
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const N = Number(process.argv[2] ?? 2000);
  const ini = Number(process.argv[3] ?? 1);
  const porCenario = new Map();
  const exemplos = new Map();
  let falhas = 0;
  let ambiguos = 0;
  for (let s = ini; s < ini + N; s++) {
    const caso = gerarCaso(s);
    let res;
    try { res = conferir(caso); } catch (e) { res = { erros: [`EXCEÇÃO ${e.message}`] }; }
    if (res.ambiguo) ambiguos++;
    for (const c of caso.cenario) {
      const v = porCenario.get(c) ?? { n: 0, f: 0 };
      v.n++; if (res.erros.length) v.f++;
      porCenario.set(c, v);
    }
    if (res.erros.length) {
      falhas++;
      const chave = res.erros[0].split(' ')[0] + ' ' + caso.cenario.filter((c) => !['repete-virada', 'sem-fonte', 'etapa-1.0'].includes(c)).join('+');
      if (!exemplos.has(chave)) exemplos.set(chave, { seed: s, cenario: caso.cenario.join(','), erros: res.erros });
    }
  }
  console.log(`casos: ${N} | passaram: ${N - falhas} | falharam: ${falhas} (${((falhas / N) * 100).toFixed(2)}%) | ambíguos avisados: ${ambiguos}`);
  console.log('por cenário (falhas/casos):');
  for (const [c, v] of [...porCenario].sort()) console.log(`  ${c.padEnd(18)} ${v.f}/${v.n}`);
  console.log('exemplos de falha:');
  for (const [k, v] of exemplos) console.log(`  [${k}] seed=${v.seed} {${v.cenario}} → ${v.erros.join('; ')}`);
}
