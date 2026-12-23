// Gerador de planilhas orçamentárias sintéticas no formato que o Gemini devolve
// por bloco de páginas, com o "gabarito" (total e serviços verdadeiros).
// Reproduz os formatos de PDF já vistos (Várzea, Batalha, Igarapé, Jaguaribe)
// e combinações deles, para a bateria em massa da consolidação.

export function rng(seed) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

const VERBOS = ['Execução de', 'Fornecimento e instalação de', 'Assentamento de', 'Aplicação de', 'Demolição de', 'Escavação de', 'Lançamento de', 'Montagem de', 'Pintura de', 'Regularização de'];
const OBJETOS = ['alvenaria em bloco cerâmico', 'piso cimentado', 'concreto armado fck 25', 'tubo PVC 100 mm', 'meio-fio de concreto', 'calçada em concreto', 'reboco paulista', 'forro de PVC', 'luminária LED', 'porta de madeira', 'telha cerâmica', 'pavimento em paralelepípedo', 'base de brita graduada', 'imprimação', 'CBUQ', 'sarjeta', 'boca de lobo', 'caixa de passagem', 'quadro de distribuição', 'grama em placa'];
const ETAPAS = ['SERVIÇOS PRELIMINARES', 'MOVIMENTO DE TERRA', 'INFRAESTRUTURA', 'SUPERESTRUTURA', 'ALVENARIA', 'COBERTURA', 'REVESTIMENTOS', 'PISOS', 'ESQUADRIAS', 'INSTALAÇÕES ELÉTRICAS', 'INSTALAÇÕES HIDROSSANITÁRIAS', 'PINTURA', 'PAVIMENTAÇÃO', 'DRENAGEM', 'SERVIÇOS FINAIS'];
const UNIDADES = ['M2', 'M3', 'M', 'UN', 'KG', 'H', 'T'];
const REMETE = [undefined, 'Planilha em Anexo', 'Planilha anexa', 'VER ANEXO', 'Anexo I', 'PLANILHA EM ANEXO'];

const r2 = (x) => Math.round(x * 100) / 100;

function escolher(r, arr) { return arr[Math.floor(r() * arr.length)]; }

let contadorDesc = 0;
function novoServico(r, cfg) {
  const tipoCod = r();
  let codigo, fonte, propria = false;
  if (tipoCod < 0.55) { codigo = String(80000 + Math.floor(r() * 25000)); fonte = 'SINAPI'; }
  else if (tipoCod < 0.68) { codigo = String(1000 + Math.floor(r() * 9000)); fonte = 'ORSE'; }
  else if (tipoCod < 0.78) { codigo = `C${1000 + Math.floor(r() * 4000)}`; fonte = 'SEINFRA'; }
  else {
    propria = true;
    const n = 1 + Math.floor(r() * 40);
    codigo = escolher(r, [`COMP ${String(n).padStart(2, '0')}`, `COMPOSIÇÃO ${String(n).padStart(2, '0')}`, `C${1100 + n}_ADAP`, `CPU-${n}`]);
    fonte = escolher(r, ['PROPRIA', 'Própria', 'COMPOSIÇÃO PRÓPRIA', undefined]);
  }
  // Planilha que não traz a fonte na linha (Várzea): só para SINAPI, quando o edital diz que usa SINAPI
  if (fonte === 'SINAPI' && cfg.semFonte) fonte = undefined;
  const quantidade = r2(0.5 + r() * (r() < 0.2 ? 5000 : 300));
  const pu = r2(0.5 + r() * (r() < 0.1 ? 50000 : 900));
  contadorDesc++;
  return {
    tipo: 'servico', codigo, fonte, propria,
    descricao: `${escolher(r, VERBOS)} ${escolher(r, OBJETOS)} ${contadorDesc}`,
    unidade: escolher(r, UNIDADES), quantidade, preco_unitario_com_bdi: pu, preco_total: r2(quantidade * pu),
  };
}

/** Planilha em árvore: [{ titulo, filhos: [serviço | {titulo, filhos}] }] */
function novaPlanilha(r, cfg, nEtapas) {
  const etapas = [];
  for (let e = 0; e < nEtapas; e++) {
    const filhos = [];
    const subgrupos = r() < 0.3;
    const n = 1 + Math.floor(r() * (cfg.grande ? 25 : 8));
    if (subgrupos) {
      const ns = 2 + Math.floor(r() * 3);
      for (let s = 0; s < ns; s++) {
        const ff = [];
        for (let k = 0; k < Math.max(1, Math.floor(n / ns)); k++) ff.push(novoServico(r, cfg));
        filhos.push({ titulo: `${escolher(r, ETAPAS)} - PARTE ${s + 1}`, filhos: ff });
      }
    } else {
      for (let k = 0; k < n; k++) filhos.push(novoServico(r, cfg));
    }
    etapas.push({ titulo: escolher(r, ETAPAS), filhos });
  }
  return etapas;
}

const totalNo = (no) => no.tipo === 'servico' ? no.preco_total : no.filhos.reduce((s, f) => s + totalNo(f), 0);
const totalPlanilha = (p) => r2(p.reduce((s, e) => s + totalNo(e), 0));

/** Linhas no formato do Gemini, na ordem do PDF. */
function linearizar(planilha, estilo, opcoes = {}) {
  const linhas = [];
  const andar = (no, codigo, nivel) => {
    if (no.tipo === 'servico') {
      const l = { item_codigo: codigo, nivel, tipo: 'servico', codigo: no.codigo, fonte: no.fonte, descricao: no.descricao, unidade: no.unidade, quantidade: no.quantidade };
      if (opcoes.semPreco) { /* quantitativos: sem preço */ }
      else if (opcoes.divisorBdi) {
        const pu = r2(no.preco_unitario_com_bdi / opcoes.divisorBdi);
        l.preco_unitario_sem_bdi = pu; l.preco_total = r2(no.quantidade * pu);
      } else if (opcoes.soSemBdi) {
        l.preco_unitario_sem_bdi = no.preco_unitario_com_bdi; l.preco_total = no.preco_total;
      } else { l.preco_unitario_com_bdi = no.preco_unitario_com_bdi; l.preco_total = no.preco_total; }
      if (no.remete !== undefined || no.remeteSub) { l.codigo = no.remete; l.fonte = no.remete; }
      linhas.push(l);
      return;
    }
    const g = { item_codigo: codigo, nivel, tipo: 'grupo', descricao: no.titulo };
    if (!opcoes.semPreco && !opcoes.semTotaisGrupo) g.preco_total = r2(totalNo(no) / (opcoes.divisorBdi ?? 1));
    linhas.push(g);
    if (opcoes.soGrupos && nivel >= 1) return;
    no.filhos.forEach((f, i) => andar(f, `${codigo.replace(/\.0$/, '')}.${i + 1}`, nivel + 1));
  };
  planilha.forEach((e, i) => andar(e, estilo === 'ponto-zero' ? `${i + 1}.0` : `${i + 1}`, 1));
  return linhas;
}

/**
 * Um caso: { blocos, gabarito: { total, servicos } , cenario }.
 * cenario descreve o que foi sorteado, para agrupar as falhas.
 */
export function gerarCaso(seed) {
  const r = rng(seed);
  const cfg = { semFonte: r() < 0.3, grande: r() < 0.15 };
  const cen = [];
  if (cfg.semFonte) cen.push('sem-fonte');
  const estilo = r() < 0.35 ? 'ponto-zero' : 'simples';
  if (estilo === 'ponto-zero') cen.push('etapa-1.0');

  const doc = []; // sequência de linhas do PDF
  let total = 0;
  let nServicos = 0;
  const contar = (p, mult = 1) => { total += mult * totalPlanilha(p); };

  const modo = r();
  let principal; // planilha cujas cópias podem aparecer
  if (modo < 0.3) {
    // RESUMO + sub-orçamentos (Batalha)
    cen.push('resumo+sub');
    const nSubs = 1 + Math.floor(r() * 2);
    const subs = [];
    for (let s = 0; s < nSubs; s++) subs.push(novaPlanilha(r, cfg, 2 + Math.floor(r() * 6)));
    // sub-orçamento aninhado: uma linha dentro do sub 0 remete a outro (arquibancada)
    let aninhado = null;
    if (r() < 0.4) {
      cen.push('aninhado');
      aninhado = novaPlanilha(r, cfg, 1 + Math.floor(r() * 4));
      const k = r() < 0.5 ? 1 : 2 + Math.floor(r() * 3);
      const etapa = subs[0][subs[0].length - 1];
      etapa.filhos.push({ tipo: 'servico', remeteSub: true, remete: escolher(r, REMETE), descricao: 'Construção de arquibancada', unidade: 'UN',
        quantidade: k, preco_unitario_com_bdi: totalPlanilha(aninhado), preco_total: r2(k * totalPlanilha(aninhado)) });
    }
    const resumo = [];
    const diretos = Math.floor(r() * 3);
    for (let d = 0; d < diretos; d++) resumo.push(novoServico(r, cfg));
    const mults = [];
    subs.forEach((sp, s) => {
      const m = r() < 0.7 ? 1 : 2 + Math.floor(r() * 3);
      mults.push(m);
      resumo.push({ tipo: 'servico', remeteSub: true, remete: escolher(r, REMETE), descricao: `CONSTRUÇÃO DE ${['QUADRA', 'PRAÇA', 'UBS', 'ESCOLA'][s % 4]}`, unidade: 'UN',
        quantidade: m, preco_unitario_com_bdi: totalPlanilha(sp), preco_total: r2(m * totalPlanilha(sp)) });
    });
    if (mults.some((m) => m > 1)) cen.push('multiplicador');
    // resumo é uma lista plana (1.0, 2.0, 3.0 …) de serviços
    const resumoNoFim = r() < 0.2;
    if (resumoNoFim) cen.push('resumo-no-fim');
    const linhasResumo = [];
    resumo.forEach((s, i) => {
      linhasResumo.push({ item_codigo: estilo === 'ponto-zero' ? `${i + 1}.0` : `${i + 1}`, nivel: 1, tipo: 'servico', codigo: s.remeteSub ? s.remete : s.codigo,
        fonte: s.remeteSub ? s.remete : s.fonte, descricao: s.descricao, unidade: s.unidade, quantidade: s.quantidade,
        preco_unitario_com_bdi: s.preco_unitario_com_bdi, preco_total: s.preco_total });
    });
    if (!resumoNoFim) doc.push(...linhasResumo);
    total += resumo.reduce((t, s) => t + s.preco_total, 0);
    nServicos += diretos;
    subs.forEach((sp, s) => {
      doc.push(...linearizar(sp, estilo));
      nServicos += sp.flatMap(function f(n) { return n.tipo === 'servico' ? [n] : n.filhos.flatMap(f); }).filter((x) => !x.remeteSub).length;
    });
    if (aninhado) {
      doc.push(...linearizar(aninhado, estilo, r() < 0.5 ? { soSemBdi: true } : {}));
      nServicos += aninhado.flatMap(function f(n) { return n.tipo === 'servico' ? [n] : n.filhos.flatMap(f); }).length;
    }
    if (resumoNoFim) doc.push(...linhasResumo);
    principal = subs[0];
  } else if (modo < 0.42) {
    // vários lotes com numeração reiniciada (obras diferentes)
    cen.push('lotes');
    const nl = 2 + Math.floor(r() * 2);
    const iguais = r() < 0.25;
    if (iguais) cen.push('lotes-iguais');
    let primeira = null;
    for (let l = 0; l < nl; l++) {
      const p = iguais && primeira ? primeira : novaPlanilha(r, cfg, 1 + Math.floor(r() * 5));
      primeira = primeira ?? p;
      doc.push(...linearizar(p, estilo));
      contar(p);
      nServicos += p.flatMap(function f(n) { return n.tipo === 'servico' ? [n] : n.filhos.flatMap(f); }).length;
      if (l === 0) principal = p;
    }
  } else {
    cen.push('simples');
    const p = novaPlanilha(r, cfg, 2 + Math.floor(r() * 12));
    doc.push(...linearizar(p, estilo));
    contar(p);
    nServicos += p.flatMap(function f(n) { return n.tipo === 'servico' ? [n] : n.filhos.flatMap(f); }).length;
    principal = p;
  }

  // Cópias que o PDF traz além da planilha (Várzea)
  const antes = [];
  const depois = [];
  if (r() < 0.3) {
    cen.push('quantitativos');
    let q = linearizar(principal, estilo, { semPreco: true });
    if (r() < 0.5) q = q.slice(1 + Math.floor(r() * Math.min(4, q.length - 1))); // começa no meio
    antes.push(...q);
  }
  if (r() < 0.2) {
    cen.push('resumo-etapas');
    const linhas = principal.map((e, i) => ({ item_codigo: estilo === 'ponto-zero' ? `${i + 1}.0` : `${i + 1}`, nivel: 1, tipo: 'servico',
      descricao: e.titulo, preco_total: r2(totalNo(e)) }));
    (r() < 0.5 ? antes : depois).push(...linhas);
  }
  if (r() < 0.3) { cen.push('cronograma'); depois.push(...linearizar(principal, estilo, { soGrupos: true })); }
  if (r() < 0.3) { cen.push('copia-sem-bdi'); depois.push(...linearizar(principal, estilo, { divisorBdi: 1.2288 })); }
  const sequencia = [...antes, ...doc, ...depois];

  // Blocos de páginas, com repetição na virada
  const blocos = [];
  let i = 0;
  let pagina = 1;
  const temTotal = r() < 0.9;
  if (!temTotal) cen.push('sem-total-edital');
  const bases = cfg.semFonte || r() < 0.8 ? ['SINAPI', 'ORSE', 'SEINFRA'] : ['SEINFRA', 'ORSE'];
  while (i < sequencia.length) {
    const tam = 4 + Math.floor(r() * 30);
    let itens = sequencia.slice(i, i + tam);
    if (blocos.length > 0 && r() < 0.3) {
      const rep = 1 + Math.floor(r() * 2);
      itens = [...sequencia.slice(Math.max(0, i - rep), i), ...itens];
      if (!cen.includes('repete-virada')) cen.push('repete-virada');
    }
    const cab = blocos.length === 0
      ? { bases_utilizadas: bases, bdi_percentual: 22.88, ...(temTotal ? { valor_total_com_bdi: r2(total) } : {}) }
      : {};
    blocos.push({ arquivo_ordem: 1, pagina_inicio: pagina, pagina_fim: pagina + 5, cabecalho: cab, itens: itens.map((x) => ({ ...x })), composicoes: [] });
    pagina += 6;
    i += tam;
  }
  return { blocos, gabarito: { total: r2(total), servicos: nServicos }, cenario: cen, temTotal };
}
