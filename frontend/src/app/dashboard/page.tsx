import { createClient } from '@/lib/supabase/server';
import { formatBRL, formatDate, statusColor, statusLabel } from '@/lib/utils';
import { getUsuarioAtual } from '@/lib/auth';
import { RowActions } from './row-actions';
import Link from 'next/link';
import { Plus, FileText } from 'lucide-react';
import { AppShell } from '@/components/app-shell';

export const metadata = { title: 'Painel — OrçaPav AI' };

interface DashboardRow {
  id: string;
  titulo: string;
  numero_edital: string | null;
  orgao_licitante: string | null;
  municipio: string | null;
  uf: string | null;
  status: string;
  data_abertura: string | null;
  valor_total_edital: number | null;
  valor_proposta_pavcon: number | null;
  bdi_referencia_edital: number | null;
  bdi_pavcon: number | null;
  desconto_percentual: number | null;
  criado_por_nome: string | null;
  created_at: string;
  fase1_concluida_em: string | null;
  finalizada_em: string | null;
  qtd_arquivos: number;
  qtd_itens_extraidos: number;
  qtd_composicoes_proprias: number;
  aguarda_acao_humana: boolean;
}

export default async function DashboardPage({
  searchParams,
}: {
  searchParams: Promise<{ error?: string; deleted?: string }>;
}) {
  const params = await searchParams;
  const supabase = await createClient();
  const usuarioAtual = await getUsuarioAtual();
  const userIsAdmin = usuarioAtual?.ativo === true && usuarioAtual.role === 'admin';

  const { data: licitacoes, error } = await supabase
    .from('vw_dashboard_licitacoes')
    .select('*')
    .order('created_at', { ascending: false })
    .returns<DashboardRow[]>();

  // Soma do preco_total das composições extraídas (só linhas tipo "servico",
  // pra não duplicar com grupos agregadores). Permite validar se o total
  // bate com o orçamento referência do edital.
  const ids = (licitacoes ?? []).map((l) => l.id);
  const { data: precos } = ids.length
    ? await supabase
        .from('composicoes_extraidas')
        .select('licitacao_id, preco_total')
        .in('licitacao_id', ids)
        .eq('tipo_linha', 'servico')
    : { data: [] };
  const totalExtraidoByLic = new Map<string, number>();
  (precos ?? []).forEach((row) => {
    if (row.preco_total != null) {
      totalExtraidoByLic.set(
        row.licitacao_id as string,
        (totalExtraidoByLic.get(row.licitacao_id as string) ?? 0) +
          Number(row.preco_total),
      );
    }
  });

  return (
    <AppShell
      ativo="painel"
      largura="larga"
      titulo="Orçamentos"
      subtitulo={`${licitacoes?.length ?? 0} licitação(ões) cadastrada(s)`}
      acao={
        <Link href="/licitacoes/nova" className="ds-btn ds-btn-p">
          <Plus size={16} /> Novo orçamento
        </Link>
      }
    >
        {params.error && (
          <div className="mb-6 rounded-md bg-red-50 p-3 text-sm text-red-800">
            {decodeURIComponent(params.error)}
          </div>
        )}
        {params.deleted && (
          <div className="mb-6 rounded-md bg-emerald-50 p-3 text-sm text-emerald-800">
            Licitação removida.
          </div>
        )}
        {error && (
          <div className="rounded-md bg-red-50 p-4 text-sm text-red-800">
            Erro ao carregar licitações: {error.message}
          </div>
        )}

        {!error && (!licitacoes || licitacoes.length === 0) && (
          <div className="ds-card p-12 text-center">
            <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-full bg-pavcon-navy-50">
              <FileText size={22} className="text-pavcon-navy" />
            </div>
            <p className="text-sm text-zinc-600">
              Nenhum orçamento cadastrado ainda. Clique em <strong className="text-pavcon-navy">Novo orçamento</strong> pra começar.
            </p>
          </div>
        )}

        {licitacoes && licitacoes.length > 0 && (
          <div className="ds-card overflow-hidden">
            <table className="min-w-full divide-y divide-zinc-200 text-sm">
              <thead className="bg-zinc-50">
                <tr>
                  <Th>Título / Edital</Th>
                  <Th>Órgão</Th>
                  <Th>Status</Th>
                  <Th>Valor extraído</Th>
                  <Th>Itens</Th>
                  <Th>Criada em</Th>
                  {userIsAdmin && <Th className="text-right">Ações</Th>}
                </tr>
              </thead>
              <tbody className="divide-y divide-zinc-200">
                {licitacoes.map((l) => {
                  const valorExtraido = totalExtraidoByLic.get(l.id) ?? null;
                  const valorRef = l.valor_total_edital;
                  const diff =
                    valorExtraido != null && valorRef != null
                      ? valorExtraido - valorRef
                      : null;
                  return (
                    <tr key={l.id} className="transition-colors hover:bg-zinc-50">
                      <td className="px-4 py-3 align-top">
                        <Link href={`/licitacoes/${l.id}`} className="font-semibold text-pavcon-navy hover:text-pavcon-navy-dark hover:underline">
                          {l.titulo}
                        </Link>
                        {l.numero_edital && (
                          <div className="text-xs text-zinc-500">{l.numero_edital}</div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-zinc-700">
                        {l.orgao_licitante ?? '—'}
                        {l.municipio && (
                          <div className="text-xs text-zinc-500">
                            {l.municipio}{l.uf ? `/${l.uf}` : ''}
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top">
                        <span className={statusColor(l.status)}>
                          {statusLabel(l.status)}
                        </span>
                        {l.aguarda_acao_humana && (
                          <div className="mt-1 inline-flex items-center gap-1 text-xs font-medium text-pavcon-orange-dark">
                            ⚠ aguarda você
                          </div>
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-zinc-700">
                        {valorExtraido != null ? (
                          <>
                            <div className="font-medium">{formatBRL(valorExtraido)}</div>
                            {valorRef != null && (
                              <div className="text-xs text-zinc-500">
                                ref: {formatBRL(valorRef)}
                                {diff != null && Math.abs(diff) > 0.01 && (
                                  <span
                                    className={`ml-1 ${diff > 0 ? 'text-amber-700' : 'text-red-700'}`}
                                  >
                                    ({diff > 0 ? '+' : ''}
                                    {formatBRL(diff)})
                                  </span>
                                )}
                              </div>
                            )}
                          </>
                        ) : (
                          '—'
                        )}
                      </td>
                      <td className="px-4 py-3 align-top text-zinc-700">
                        {l.qtd_itens_extraidos > 0 ? l.qtd_itens_extraidos : '—'}
                      </td>
                      <td className="px-4 py-3 align-top text-zinc-500">
                        {formatDate(l.created_at)}
                      </td>
                      {userIsAdmin && (
                        <td className="px-4 py-3 align-top text-right">
                          <RowActions licitacaoId={l.id} titulo={l.titulo} />
                        </td>
                      )}
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
        )}
    </AppShell>
  );
}

function Th({
  children,
  className = '',
}: {
  children: React.ReactNode;
  className?: string;
}) {
  return (
    <th
      className={`ds-micro px-4 py-3 text-left ${className}`}
    >
      {children}
    </th>
  );
}
