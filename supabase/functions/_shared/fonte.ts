// Normaliza a "fonte" (banco de referência) vinda do LLM para um valor do enum
// fonte_referencia do banco. Valor desconhecido vira OUTRA e o original fica
// registrado pelo chamador (metadata.fonte_original), para não derrubar o
// INSERT inteiro por causa de um "DER-MG" ou "SMOP INFRA".

export const FONTES_VALIDAS = new Set([
  'SINAPI', 'SICRO', 'SICRO3', 'SEINFRA', 'ORSE', 'SBC', 'PROPRIA', 'OUTRA',
  'SEDOP', 'SETOP', 'EMBASA', 'FDE', 'CPOS', 'SUDECAP', 'IOPES', 'AGESUL',
  'EMOP', 'SCO', 'DERPR', 'CAEMA', 'CAERN', 'COMPESA', 'SIURB', 'AGETOP', 'MAPP',
  'TCE', 'GOINFRA', 'CPTM', 'SMOP', 'DNIT', 'CESAN', 'SABESP', 'CASAN', 'AGEHAB',
]);

const ALIASES: Array<[RegExp, string]> = [
  [/^(COMP(OSI[CÇ][AÃ]O)?\s*)?PR[OÓ]PRIA|^CPU|^COMPOSI[CÇ][AÃ]O\s+PR[OÓ]PRIA|^PR[OÓ]PRIO/, 'PROPRIA'],
  [/^SICRO\s*-?\s*3|^SICRO3/, 'SICRO3'],
  [/^SICRO/, 'SICRO'],
  [/^AGETOP/, 'AGETOP'],
  [/^SIURB/, 'SIURB'],
  [/^SMOP/, 'SMOP'],
  [/^DER\s*-?\s*PR$/, 'DERPR'],
  [/^SINAPI/, 'SINAPI'],
  [/^SEINFRA/, 'SEINFRA'],
  [/^ORSE/, 'ORSE'],
  [/^SETOP/, 'SETOP'],
  [/^SEDOP/, 'SEDOP'],
  [/^GOINFRA/, 'GOINFRA'],
];

export function normalizeFonte(raw: unknown): { fonte: string | null; original: string | null } {
  if (raw == null) return { fonte: null, original: null };
  const u = String(raw).toUpperCase().trim();
  if (!u) return { fonte: null, original: null };
  if (FONTES_VALIDAS.has(u)) return { fonte: u, original: null };
  for (const [re, f] of ALIASES) if (re.test(u)) return { fonte: f, original: u };
  return { fonte: 'OUTRA', original: u };
}

const CLASSES = new Set(['INSUMO', 'COMPOSICAO', 'MAT', 'EQUIPAMENTO', 'MAO_DE_OBRA', 'MATERIAL', 'SERVICO']);

/** Classe de subitem de composição própria → enum classe_item_composicao. */
export function normalizeClasse(raw: unknown): string {
  const u = String(raw ?? '').toUpperCase().trim().replace(/[\s-]+/g, '_');
  if (CLASSES.has(u)) return u;
  if (/^M[AÃ]O_?DE_?OBRA|^MO$/.test(u)) return 'MAO_DE_OBRA';
  if (/^EQUIP/.test(u)) return 'EQUIPAMENTO';
  if (/^MATERI/.test(u)) return 'MATERIAL';
  if (/^COMPOS|^AUX/.test(u)) return 'COMPOSICAO';
  if (/^SERV/.test(u)) return 'SERVICO';
  return 'INSUMO';
}
