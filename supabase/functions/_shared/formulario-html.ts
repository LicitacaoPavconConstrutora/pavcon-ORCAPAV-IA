// =============================================================================
// Lê um <form> de HTML e monta o que o NAVEGADOR enviaria ao clicar no botão
// de envio: inputs hidden/text/number, radio e checkbox marcados, <select> com
// a opção selecionada (ou a primeira), <textarea> e o botão de submit clicado.
// Puro (sem Deno): testado em tests/formulario-html.test.mjs.
// =============================================================================

export interface Formulario {
  action: string;
  method: string;
  /** Pares na ordem do HTML; nomes repetidos (checkbox[]) aparecem várias vezes. */
  campos: [string, string][];
  /** Texto dos botões de envio, para registro ("Próximo >>", "Salvar"). */
  botoes: string[];
}

const ENTIDADES: Record<string, string> = { amp: '&', lt: '<', gt: '>', quot: '"', apos: "'", nbsp: '\u00a0' };

export function decodificar(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|[a-z]+);/gi, (m, e: string) => {
    if (e[0] === '#') {
      const n = e[1] === 'x' || e[1] === 'X' ? parseInt(e.slice(2), 16) : parseInt(e.slice(1), 10);
      return Number.isFinite(n) ? String.fromCodePoint(n) : m;
    }
    return ENTIDADES[e.toLowerCase()] ?? m;
  });
}

function atributos(tag: string): Record<string, string | true> {
  const out: Record<string, string | true> = {};
  const re = /([a-zA-Z_:][-a-zA-Z0-9_:.]*)(?:\s*=\s*(?:"([^"]*)"|'([^']*)'|([^\s"'>]+)))?/g;
  const corpo = tag.replace(/^<\s*[a-zA-Z]+/, '').replace(/\/?>$/, '');
  let m: RegExpExecArray | null;
  while ((m = re.exec(corpo))) {
    const v = m[2] ?? m[3] ?? m[4];
    out[m[1].toLowerCase()] = v === undefined ? true : decodificar(v);
  }
  return out;
}

/** Primeiro <form> cujo action contém `filtroAction` (ou o primeiro form, sem filtro). */
export function lerFormulario(html: string, filtroAction?: string): Formulario | null {
  const reForm = /<form\b[^>]*>([\s\S]*?)<\/form>/gi;
  let m: RegExpExecArray | null;
  while ((m = reForm.exec(html))) {
    const abre = m[0].slice(0, m[0].indexOf('>') + 1);
    const at = atributos(abre);
    const action = typeof at.action === 'string' ? at.action : '';
    if (filtroAction && !action.includes(filtroAction)) continue;
    const corpo = m[1];
    const campos: [string, string][] = [];
    const botoes: string[] = [];
    let botaoUsado = false;
    // inputs, selects e textareas na ordem em que aparecem
    const reCampo = /<input\b[^>]*>|<select\b[^>]*>[\s\S]*?<\/select>|<textarea\b[^>]*>[\s\S]*?<\/textarea>|<button\b[^>]*>[\s\S]*?<\/button>/gi;
    let c: RegExpExecArray | null;
    while ((c = reCampo.exec(corpo))) {
      const bruto = c[0];
      const tagAbre = bruto.slice(0, bruto.indexOf('>') + 1);
      const a = atributos(tagAbre);
      const nome = typeof a.name === 'string' ? a.name : null;
      if (a.disabled) continue;
      if (/^<select/i.test(bruto)) {
        if (!nome) continue;
        const opcoes = [...bruto.matchAll(/<option\b[^>]*>([\s\S]*?)<\/option>/gi)];
        const sel = opcoes.find((o) => /\sselected\b/i.test(o[0].slice(0, o[0].indexOf('>') + 1))) ?? opcoes[0];
        if (sel) {
          const oa = atributos(sel[0].slice(0, sel[0].indexOf('>') + 1));
          campos.push([nome, typeof oa.value === 'string' ? oa.value : decodificar(sel[1].trim())]);
        }
        continue;
      }
      if (/^<textarea/i.test(bruto)) {
        if (nome) campos.push([nome, decodificar(bruto.replace(/^<textarea\b[^>]*>/i, '').replace(/<\/textarea>$/i, ''))]);
        continue;
      }
      const tipo = (typeof a.type === 'string' ? a.type : 'text').toLowerCase();
      const valor = typeof a.value === 'string' ? a.value : '';
      if (/^<button/i.test(bruto) || tipo === 'submit' || tipo === 'image') {
        const rotulo = /^<button/i.test(bruto) ? decodificar(bruto.replace(/<[^>]+>/g, '').trim()) : valor;
        if (tipo === 'button') continue;
        botoes.push(rotulo);
        // o navegador manda só o botão clicado: o primeiro de envio
        if (nome && !botaoUsado) { campos.push([nome, valor]); botaoUsado = true; }
        continue;
      }
      if (!nome) continue;
      if (tipo === 'radio' || tipo === 'checkbox') {
        if (a.checked) campos.push([nome, typeof a.value === 'string' ? a.value : 'on']);
        continue;
      }
      if (tipo === 'file' || tipo === 'reset') continue;
      campos.push([nome, valor]);
    }
    return { action, method: (typeof at.method === 'string' ? at.method : 'get').toLowerCase(), campos, botoes };
  }
  return null;
}

/** Troca (ou acrescenta) o valor de um campo de nome único. */
export function definirCampo(f: Formulario, nome: string, valor: string): void {
  const i = f.campos.findIndex(([n]) => n === nome);
  if (i >= 0) {
    f.campos[i] = [nome, valor];
    for (let j = f.campos.length - 1; j > i; j--) if (f.campos[j][0] === nome) f.campos.splice(j, 1);
  } else {
    f.campos.push([nome, valor]);
  }
}

/** 1975068.36 → "1.975.068,36" (máscara mask-preco do Orçafascio). */
export function precoBR(v: number): string {
  const [int, dec] = Math.abs(v).toFixed(2).split('.');
  return `${v < 0 ? '-' : ''}${int.replace(/\B(?=(\d{3})+(?!\d))/g, '.')},${dec}`;
}

/** "1.975.068,36" → 1975068.36 */
export function lerPrecoBR(s: string): number | null {
  const t = s.replace(/[^\d,.-]/g, '');
  if (!t) return null;
  const n = Number(t.replace(/\./g, '').replace(',', '.'));
  return Number.isFinite(n) ? n : null;
}
