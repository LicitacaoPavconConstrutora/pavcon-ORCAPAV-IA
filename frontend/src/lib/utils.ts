import { clsx, type ClassValue } from 'clsx';
import { twMerge } from 'tailwind-merge';

export function cn(...inputs: ClassValue[]) {
  return twMerge(clsx(inputs));
}

const STATUS_LABEL: Record<string, string> = {
  rascunho: 'Rascunho',
  aguardando_extracao: 'Aguardando extração',
  extraindo: 'Extraindo…',
  extracao_concluida: 'Extração concluída',
  aguardando_revisao_humana: 'Aguarda revisão',
  criando_composicoes_edital: 'Cadastrando composições',
  criando_orcamento_base: 'Cadastrando orçamento base',
  fase1_concluida: 'Fase 1 concluída',
  definindo_estrategia: 'Definindo estratégia',
  gerando_proposta: 'Gerando proposta',
  finalizado: 'Finalizado',
  erro: 'Erro',
  arquivada: 'Arquivada',
};

// Pílulas de status conforme a tabela "Pill" do Design System SGQ Pavcon:
// vermelho = erro; âmbar = pendente / aguardando pessoa; azul = em execução;
// verde = concluído; neutro = elaboração / inativo.
const PILL_VERMELHO = 'ds-pill bg-red-50 text-red-600 border-red-200';
const PILL_AMBAR = 'ds-pill bg-amber-50 text-amber-800 border-amber-200';
const PILL_ANALISE = 'ds-pill bg-marca-fundo text-amber-800 border-amber-200';
const PILL_AZUL = 'ds-pill bg-blue-50 text-blue-600 border-blue-200';
const PILL_VERDE = 'ds-pill bg-emerald-50 text-emerald-700 border-emerald-200';
const PILL_NEUTRO = 'ds-pill bg-zinc-50 text-zinc-700 border-zinc-200';

const STATUS_COLOR: Record<string, string> = {
  rascunho: PILL_NEUTRO,
  aguardando_extracao: PILL_AMBAR,
  extraindo: PILL_AZUL,
  extracao_concluida: PILL_VERDE,
  aguardando_revisao_humana: PILL_AMBAR,
  criando_composicoes_edital: PILL_AZUL,
  criando_orcamento_base: PILL_AZUL,
  fase1_concluida: PILL_VERDE,
  definindo_estrategia: PILL_ANALISE,
  gerando_proposta: PILL_AZUL,
  finalizado: PILL_VERDE,
  erro: PILL_VERMELHO,
  arquivada: PILL_NEUTRO,
};

export function statusLabel(status: string) {
  return STATUS_LABEL[status] ?? status;
}

export function statusColor(status: string) {
  return STATUS_COLOR[status] ?? PILL_NEUTRO;
}

export function formatBRL(value: number | null | undefined) {
  if (value == null) return '—';
  return value.toLocaleString('pt-BR', {
    style: 'currency',
    currency: 'BRL',
    maximumFractionDigits: 2,
  });
}

export function formatDate(value: string | null | undefined) {
  if (!value) return '—';
  return new Date(value).toLocaleDateString('pt-BR');
}
