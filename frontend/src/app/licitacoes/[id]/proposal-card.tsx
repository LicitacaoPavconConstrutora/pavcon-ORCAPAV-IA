'use client';

import { useEffect, useRef, useState, useTransition } from 'react';
import { formatBRL } from '@/lib/utils';
import { recarregarSeVersaoAntiga } from '@/components/versao-nova';
import {
  abrirNovaRevisao,
  aprovarProposta,
  cadastrarPropostaOrcafascio,
  calcularProposta,
  exportPropostaCSV,
  type PropostaResult,
} from './actions';

interface Props {
  licitacaoId: string;
  status: string;
  bdiEdital: number | null;
  totalEdital: number;
  orcamentoBaseId: string | null;
  proposta: {
    desconto_percentual: number | null;
    valor_proposta_pavcon: number | null;
    orcafascio_proposta_budget_id: string | null;
  };
  usuario: { id: string; role: string } | null;
  criadoPor: string | null;
  revisaoNumero: number;
  ultimaProposta: {
    status: string;
    budget_id: string | null;
    valor_aplicado: number | null;
    valor_calculado: number;
    criado_por: string;
    criado_em: string;
    url_final: string | null;
    motivo_falha: string | null;
  } | null;
  revisaoAprovada: {
    numero: number;
    aprovada_em: string;
    valor_proposta: number;
    hash: string;
  } | null;
}

const parseNumero = (s: string) => Number(s.replace(/\s/g, '').replace(/\.(?=\d{3}(\D|$))/g, '').replace(',', '.'));

export function ProposalCard({
  licitacaoId,
  status,
  bdiEdital,
  totalEdital,
  orcamentoBaseId,
  proposta,
  usuario,
  criadoPor,
  revisaoNumero,
  ultimaProposta,
  revisaoAprovada,
}: Props) {
  const [descontoStr, setDescontoStr] = useState<string>(
    proposta.desconto_percentual != null ? String(proposta.desconto_percentual) : '',
  );
  const [aceitarMo, setAceitarMo] = useState(false);
  // Padrão: "Somente Preços" (MO fica igual). Marcado só quando o edital exige
  // desconto linear → Ajuste RDC no Orçafascio, desconto também na MO.
  const [descontoLinear, setDescontoLinear] = useState(false);
  const [usarOverride, setUsarOverride] = useState(false);
  const [overrideStr, setOverrideStr] = useState('');
  const [motivoOverride, setMotivoOverride] = useState('');
  const [motivoRevisao, setMotivoRevisao] = useState('');
  const [isPending, startTransition] = useTransition();
  const [error, setErrorBruto] = useState<string | null>(null);
  // Tela desatualizada (versão nova publicada): recarrega em vez de mostrar o erro.
  const setError = (m: string | null) => { if (!recarregarSeVersaoAntiga(m)) setErrorBruto(m); };
  const [errorUrl, setErrorUrl] = useState<string | null>(null);
  const [valorAlvoStr, setValorAlvoStr] = useState('');
  // Valor exato pedido (ex.: lance final); quando definido, o servidor acha o %.
  const [valorAlvoUsado, setValorAlvoUsado] = useState<number | null>(null);
  const [aviso, setAviso] = useState<string | null>(null);
  const [result, setResult] = useState<PropostaResult | null>(null);
  const [showTable, setShowTable] = useState(false);
  const [mostrarIguais, setMostrarIguais] = useState(false);
  const [cadastro, setCadastro] = useState<{
    budget_url?: string;
    valor_aplicado?: number;
    warnings?: string[];
  } | null>(null);

  // "Já ajustei" (aqui ou no agente): relê a proposta inicial no Orçafascio e
  // atualiza a calculadora com o mesmo desconto (ou 1% só para conferir).
  const reconferirRef = useRef<() => void>(() => {});
  useEffect(() => {
    const h = () => reconferirRef.current();
    window.addEventListener('orcapav:reconferir-inicial', h);
    return () => window.removeEventListener('orcapav:reconferir-inicial', h);
  }, []);

  const role = usuario?.role ?? '';
  const isAdmin = role === 'admin';
  const podeEditar = isAdmin || (role === 'orcamentista' && criadoPor === usuario?.id);
  const podeAprovar = isAdmin || role === 'aprovador';

  const desconto = parseNumero(descontoStr);
  const descontoValido = Number.isFinite(desconto) && desconto > 0 && desconto < 100;
  const override = parseNumero(overrideStr);
  const totalInicial = result?.total_edital_com_bdi ?? null;
  const overrideValido = !usarOverride ||
    (Number.isFinite(override) && override > 0 && override <= (totalInicial ?? totalEdital) && motivoOverride.trim().length >= 10);
  const precisaAceite = result?.requer_aceite_mo_estimada === true;

  const propostaVerificada = ultimaProposta?.status === 'verificada' &&
    ultimaProposta.budget_id === proposta.orcafascio_proposta_budget_id;
  const fuiEuQueGerei = ultimaProposta?.criado_por === usuario?.id;

  function handleCalc(pct: number = desconto, alvo: number | null = null) {
    if (alvo == null && !(Number.isFinite(pct) && pct > 0 && pct < 100)) return;
    setError(null);
    setErrorUrl(null);
    setAviso(null);
    setValorAlvoUsado(alvo);
    startTransition(async () => {
      const r = await calcularProposta(licitacaoId, pct, descontoLinear, alvo ?? undefined);
      if (r.error) {
        setError(r.error);
        setResult(null);
        setValorAlvoUsado(null);
      } else {
        setResult(r);
        if (alvo != null) setDescontoStr(r.desconto_solicitado_pct.toFixed(4).replace('.', ','));
        setAceitarMo(false);
        setShowTable(true);
      }
    });
  }

  useEffect(() => {
    reconferirRef.current = () => {
      if (valorAlvoUsado != null) handleCalc(desconto, valorAlvoUsado);
      else handleCalc(descontoValido ? desconto : 1);
    };
  });

  // Ao abrir a página, já lê a proposta inicial no Orçafascio e compara com o
  // órgão: ninguém precisa clicar para ver o que está acima.
  useEffect(() => {
    if (status !== 'fase1_concluida' || !orcamentoBaseId) return;
    const t = setTimeout(() => reconferirRef.current(), 0);
    return () => clearTimeout(t);
  }, [status, orcamentoBaseId]);

  // Só mostra totais da proposta quando há um desconto (ou valor) escolhido;
  // a leitura automática usa 1% apenas para trazer a proposta inicial.
  const mostrarProposta = result != null &&
    (valorAlvoUsado != null || (descontoValido && Math.abs(result.desconto_solicitado_pct - desconto) < 1e-9));

  function handleCadastrar() {
    if (!result || !(descontoValido || valorAlvoUsado != null) || !orcamentoBaseId) return;
    if (precisaAceite && !aceitarMo) return;
    if (!overrideValido) return;
    const alvo = usarOverride ? override : result.total_proposta_com_bdi;
    if (!confirm(
      `Gerar a proposta no Orçafascio por ${formatBRL(alvo)}?\n\n` +
      '• Copia a proposta inicial (orçamento base no Orçafascio)\n' +
      (descontoLinear
        ? '• Aplica "Ajustar valor" com Ajuste RDC (desconto linear, mão de obra inclusive) até esse total\n'
        : '• Aplica "Ajustar valor" com "Somente Preços" (a mão de obra fica igual) até esse total\n') +
      '• Confere se o orçamento abre antes de vincular\n\n' +
      'O valor final gravado é o que o Orçafascio mostrar depois do ajuste.',
    )) return;
    setError(null);
    setErrorUrl(null);
    setAviso(null);
    setCadastro(null);
    startTransition(async () => {
      const r = await cadastrarPropostaOrcafascio(licitacaoId, result.desconto_solicitado_pct, {
        descontoLinear,
        ...(valorAlvoUsado != null && !usarOverride ? { valorAlvo: valorAlvoUsado } : {}),
        ...(usarOverride ? { valorOverride: override, motivoOverride: motivoOverride.trim() } : {}),
      });
      if (r.error) {
        setErrorUrl(r.budget_url ?? null);
        setError(
          r.error +
          (r.orientacao ? `\n\n${r.orientacao}` : '') +
          (r.trace_id ? `\n\nCódigo de rastreio: ${r.trace_id}` : ''),
        );
      } else {
        setCadastro({ budget_url: r.budget_url, valor_aplicado: r.valor_aplicado, warnings: r.warnings });
      }
    });
  }

  function handleAprovar() {
    if (!confirm(
      'Aprovar esta proposta?\n\nA revisão fica congelada (snapshot com hash) e os itens ' +
      'ficam travados. Para mudar depois será preciso abrir uma nova revisão com motivo.',
    )) return;
    setError(null);
    startTransition(async () => {
      const r = await aprovarProposta(licitacaoId);
      if (r.error) setError(r.error);
      else setAviso('Proposta aprovada.');
    });
  }

  function handleNovaRevisao() {
    if (motivoRevisao.trim().length < 10) {
      setError('Explique o motivo da nova revisão (mínimo 10 caracteres).');
      return;
    }
    setError(null);
    startTransition(async () => {
      const r = await abrirNovaRevisao(licitacaoId, motivoRevisao);
      if (r.error) setError(r.error);
      else {
        setMotivoRevisao('');
        setAviso('Nova revisão aberta. A aprovação anterior continua guardada no histórico.');
      }
    });
  }

  function handleExportCsv() {
    if (!result) return;
    setError(null);
    startTransition(async () => {
      const r = await exportPropostaCSV(licitacaoId, result.desconto_solicitado_pct, descontoLinear, valorAlvoUsado ?? undefined);
      if (r.error || !r.csv || !r.filename) {
        setError(r.error ?? 'CSV vazio.');
        return;
      }
      const blob = new Blob([r.csv], { type: 'text/csv;charset=utf-8' });
      const url = URL.createObjectURL(blob);
      const a = document.createElement('a');
      a.href = url;
      a.download = r.filename;
      document.body.appendChild(a);
      a.click();
      document.body.removeChild(a);
      URL.revokeObjectURL(url);
    });
  }

  if (status !== 'fase1_concluida' && status !== 'finalizado') return null;

  // ---------------------------------------------------------------------------
  // Proposta aprovada (somente leitura)
  // ---------------------------------------------------------------------------
  if (status === 'finalizado') {
    return (
      <section className="space-y-3 rounded-lg border border-emerald-300 bg-emerald-50 p-6">
        <h2 className="text-sm font-semibold text-emerald-900">
          Proposta aprovada — revisão {revisaoAprovada?.numero ?? revisaoNumero}
        </h2>
        <dl className="grid grid-cols-1 gap-3 text-sm md:grid-cols-3">
          <div>
            <dt className="text-xs text-emerald-800">Valor da proposta</dt>
            <dd className="font-semibold text-emerald-950">
              {formatBRL(revisaoAprovada?.valor_proposta ?? proposta.valor_proposta_pavcon ?? 0)}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-emerald-800">Desconto</dt>
            <dd className="font-semibold text-emerald-950">
              {proposta.desconto_percentual != null ? `${proposta.desconto_percentual}%` : '—'}
            </dd>
          </div>
          <div>
            <dt className="text-xs text-emerald-800">Aprovada em</dt>
            <dd className="font-semibold text-emerald-950">
              {revisaoAprovada ? new Date(revisaoAprovada.aprovada_em).toLocaleString('pt-BR') : '—'}
            </dd>
          </div>
        </dl>
        {revisaoAprovada && (
          <p className="break-all font-mono text-[11px] text-emerald-800">
            Hash da revisão: {revisaoAprovada.hash}
          </p>
        )}
        {ultimaProposta?.url_final && (
          <a href={ultimaProposta.url_final} target="_blank" rel="noreferrer"
            className="inline-block text-xs text-emerald-900 underline">
            Abrir a proposta no Orçafascio
          </a>
        )}
        {podeEditar && (
          <div className="space-y-2 border-t border-emerald-200 pt-3">
            <label className="block text-xs font-medium text-emerald-900" htmlFor="motivo-revisao">
              Precisa alterar? Abra uma nova revisão (a aprovada fica no histórico)
            </label>
            <textarea
              id="motivo-revisao"
              value={motivoRevisao}
              onChange={(e) => setMotivoRevisao(e.target.value)}
              rows={2}
              placeholder="Motivo da nova revisão"
              className="w-full rounded-md border border-emerald-300 bg-white px-2 py-1 text-sm"
            />
            <button
              onClick={handleNovaRevisao}
              disabled={isPending}
              className="rounded-md border border-emerald-400 bg-white px-3 py-1.5 text-sm font-medium text-emerald-900 hover:bg-emerald-100 disabled:opacity-50"
            >
              Abrir nova revisão
            </button>
          </div>
        )}
        {error && <p className="whitespace-pre-line rounded-md bg-red-50 p-3 text-sm text-red-800">{error}</p>}
        {aviso && <p className="rounded-md bg-white p-3 text-sm text-emerald-900">{aviso}</p>}
      </section>
    );
  }

  // Sugestões: com o resultado calculado, o total para outro percentual é
  // MO preservada + parcela descontável × (1 − p). Aproximado (o cálculo real
  // trunca item a item); ao clicar, o OrçaPav recalcula exato.
  const totalPara = (p: number) => result
    ? result.custo_mo_preservado + result.custo_outros_descontavel * (1 - p / 100)
    : null;
  const SUGESTOES = [3, 5, 8, 10, 12, 15, 20];
  const valorAlvo = parseNumero(valorAlvoStr);
  const valorAlvoValido = Number.isFinite(valorAlvo) && valorAlvo > 0;
  function escolherPct(p: number) {
    setDescontoStr(String(p).replace('.', ','));
    handleCalc(p);
  }

  // ---------------------------------------------------------------------------
  // Gerar / aprovar proposta
  // ---------------------------------------------------------------------------
  return (
    <section className="space-y-4 rounded-lg border border-amber-200 bg-amber-50 p-6">
      <div>
        <h2 className="text-sm font-semibold text-amber-900">
          Proposta readequada — revisão {revisaoNumero}
        </h2>
        <p className="mt-1 text-xs text-amber-800">
          A readequada parte da <strong>proposta inicial</strong> (o orçamento base cadastrado no
          Orçafascio). O desconto <strong>não incide sobre a mão de obra</strong>, que é a separada pelo
          próprio Orçafascio em cada item. O valor final é o que o Orçafascio mostrar depois do ajuste.
        </p>
      </div>

      {bdiEdital == null && (
        <p className="rounded-md bg-red-50 p-3 text-sm text-red-800">
          BDI do edital não informado. Preencha o BDI na revisão da extração antes de calcular.
        </p>
      )}

      <div className="grid grid-cols-1 gap-4 md:grid-cols-3">
        <div className="rounded-md border border-amber-200 bg-white p-3">
          <p className="text-[11px] uppercase tracking-wide text-zinc-500">Proposta inicial (Orçafascio)</p>
          <p className="mt-1 text-lg font-semibold text-zinc-900">
            {totalInicial != null ? formatBRL(totalInicial) : '— calcule para ler'}
          </p>
          <p className="text-[11px] text-zinc-500">Edital (planilha): {formatBRL(totalEdital)}</p>
          <p className="text-[11px] text-zinc-500">
            BDI: {bdiEdital != null ? `${bdiEdital.toFixed(2)}%` : 'não informado'}
          </p>
          {totalInicial != null && Math.abs(totalInicial - totalEdital) >= 0.01 && (
            <p className={`text-[11px] font-medium ${totalInicial > totalEdital ? 'text-red-700' : 'text-emerald-700'}`}>
              {totalInicial > totalEdital
                ? `${formatBRL(totalInicial - totalEdital)} acima do valor do órgão`
                : `${formatBRL(totalEdital - totalInicial)} abaixo do valor do órgão`}
            </p>
          )}
        </div>
        <div className="rounded-md border border-amber-200 bg-white p-3">
          <label className="text-[11px] uppercase tracking-wide text-zinc-500" htmlFor="desconto">
            Desconto pretendido
          </label>
          <div className="mt-1 flex items-baseline gap-1">
            <input
              id="desconto"
              type="text"
              inputMode="decimal"
              value={descontoStr}
              onChange={(e) => { setDescontoStr(e.target.value); setValorAlvoUsado(null); }}
              disabled={isPending || !podeEditar}
              placeholder="ex.: 10"
              className="w-24 rounded border border-zinc-300 px-2 py-1 text-lg font-semibold text-zinc-900 focus:border-amber-500 focus:outline-none disabled:opacity-50"
            />
            <span className="text-lg font-semibold text-zinc-900">%</span>
          </div>
          <p className="text-[11px] text-zinc-500">
            {valorAlvoUsado != null
              ? `Calculado para chegar a ${formatBRL(valorAlvoUsado)}`
              : descontoLinear ? 'Sobre o preço inteiro, mão de obra inclusive' : 'Só sobre custos que não são mão de obra'}
          </p>
        </div>
        <div className="rounded-md border border-emerald-200 bg-emerald-50 p-3">
          <p className="text-[11px] uppercase tracking-wide text-emerald-700">Total da proposta</p>
          <p className="mt-1 text-lg font-semibold text-emerald-900">
            {mostrarProposta ? formatBRL(result.total_proposta_com_bdi) : '—'}
          </p>
          {mostrarProposta && (
            <p className="text-[11px] text-emerald-700">
              Economia: {formatBRL(result.economia)} ({result.desconto_efetivo_global_pct.toFixed(2)}% efetivo)
            </p>
          )}
        </div>
      </div>

      <label className="flex cursor-pointer items-start gap-2 rounded-md border border-zinc-300 bg-white p-3 text-xs">
        <input
          type="checkbox"
          checked={descontoLinear}
          onChange={(e) => { setDescontoLinear(e.target.checked); setResult(null); setAceitarMo(false); setValorAlvoUsado(null); }}
          disabled={isPending || !podeEditar}
          className="mt-0.5 h-4 w-4"
        />
        <span className="text-zinc-800">
          <strong>O edital exige desconto linear?</strong>{' '}
          {descontoLinear
            ? 'Sim: o desconto vale sobre o preço inteiro, mão de obra inclusive, e o Orçafascio usa o Ajuste RDC.'
            : 'Não (padrão): a mão de obra fica igual e o Orçafascio usa "Somente Preços" (Acórdão 938/2014 TCU).'}
        </span>
      </label>

      {result?.comparacao_edital && (() => {
        const c = result.comparacao_edital;
        const acima = c.itens.filter((i) => i.diferenca > 0);
        const lista = mostrarIguais ? c.itens : acima;
        return (
          <div className={`space-y-2 rounded-md border p-3 text-xs ${c.acima_do_orgao ? 'border-red-300 bg-red-50' : 'border-emerald-300 bg-emerald-50'}`}>
            <p className={`font-semibold ${c.acima_do_orgao ? 'text-red-900' : 'text-emerald-900'}`}>
              {c.acima_do_orgao
                ? `Proposta inicial ${formatBRL(c.diferenca)} ACIMA do valor do órgão (${formatBRL(c.total_inicial)} × ${formatBRL(c.total_edital)}).`
                : `Proposta inicial dentro do valor do órgão (${formatBRL(c.total_inicial)} × ${formatBRL(c.total_edital)}).`}
            </p>
            {c.acima_do_orgao && (
              <>
                <p className="text-red-900">
                  O valor do órgão é o máximo para a contratação. O agente do OrçaPav ajusta sozinho a proposta inicial
                  no Orçafascio para ficar igual ou abaixo dele, sem mexer na mão de obra, e atualiza esta calculadora.
                  Abaixo, os itens que estão acima, do maior para o menor.
                </p>
                <button
                  type="button"
                  onClick={() => window.dispatchEvent(new CustomEvent('orcapav:ajustar-orgao'))}
                  disabled={isPending}
                  className="ds-btn ds-btn-p ds-btn-sm"
                >
                  Ajustar agora para o valor do órgão
                </button>
                <label className="flex cursor-pointer items-center gap-2 rounded border border-red-300 bg-white px-2 py-1.5 font-medium text-red-900">
                  <input
                    type="checkbox"
                    checked={isPending}
                    onChange={(e) => { if (e.target.checked) reconferirRef.current(); }}
                    disabled={isPending}
                    className="h-4 w-4"
                  />
                  {isPending ? 'Lendo o Orçafascio…' : 'Alguém ajustou itens direto no Orçafascio — conferir de novo'}
                </label>
              </>
            )}
            {c.itens.length > 0 && (
              <>
                <div className="overflow-x-auto rounded border border-zinc-200 bg-white">
                  <table className="min-w-full text-[11px]">
                    <thead className="bg-zinc-50 text-left text-zinc-600">
                      <tr>
                        <th className="px-2 py-1 font-medium">Item</th>
                        <th className="px-2 py-1 font-medium">Descrição</th>
                        <th className="px-2 py-1 text-right font-medium">Qtd edital</th>
                        <th className="px-2 py-1 text-right font-medium">Qtd Orçafascio</th>
                        <th className="px-2 py-1 text-right font-medium">PU órgão</th>
                        <th className="px-2 py-1 text-right font-medium">PU inicial</th>
                        <th className="px-2 py-1 text-right font-medium">Diferença</th>
                      </tr>
                    </thead>
                    <tbody className="divide-y divide-zinc-100">
                      {lista.map((i) => (
                        <tr key={i.item_codigo} className={i.diferenca > 0 ? 'bg-red-50/60' : ''}>
                          <td className="px-2 py-1 font-mono">{i.item_codigo}</td>
                          <td className="max-w-xs truncate px-2 py-1" title={i.descricao}>
                            {i.situacao === 'so_no_edital' ? '⚠ não está no Orçafascio — ' : i.situacao === 'so_no_orcafascio' ? '⚠ não está no edital — ' : ''}
                            {i.descricao}
                          </td>
                          <td className={`px-2 py-1 text-right ${i.qtd_edital != null && i.qtd_inicial != null && Math.abs(i.qtd_edital - i.qtd_inicial) > 0.0001 ? 'font-semibold text-red-700' : ''}`}>
                            {i.qtd_edital?.toLocaleString('pt-BR', { maximumFractionDigits: 4 }) ?? '—'}
                          </td>
                          <td className={`px-2 py-1 text-right ${i.qtd_edital != null && i.qtd_inicial != null && Math.abs(i.qtd_edital - i.qtd_inicial) > 0.0001 ? 'font-semibold text-red-700' : ''}`}>
                            {i.qtd_inicial?.toLocaleString('pt-BR', { maximumFractionDigits: 4 }) ?? '—'}
                          </td>
                          <td className="px-2 py-1 text-right">{i.pu_edital != null ? formatBRL(i.pu_edital) : '—'}</td>
                          <td className="px-2 py-1 text-right">{i.pu_inicial != null ? formatBRL(i.pu_inicial) : '—'}</td>
                          <td className={`px-2 py-1 text-right font-semibold ${i.diferenca > 0 ? 'text-red-700' : 'text-emerald-700'}`}>
                            {i.diferenca > 0 ? '+' : ''}{formatBRL(i.diferenca)}
                          </td>
                        </tr>
                      ))}
                    </tbody>
                  </table>
                </div>
                <label className="flex items-center gap-1 text-zinc-700">
                  <input type="checkbox" checked={mostrarIguais} onChange={(e) => setMostrarIguais(e.target.checked)} />
                  Mostrar também os itens abaixo do órgão ({c.itens.length - acima.length})
                </label>
              </>
            )}
          </div>
        );
      })()}

      {podeEditar && bdiEdital != null && (
        <div className="space-y-2 rounded-md border border-zinc-300 bg-white p-3 text-xs">
          <p className="font-medium text-zinc-800">Sugestões de desconto</p>
          <div className="flex flex-wrap gap-2">
            {SUGESTOES.map((p) => (
              <button
                key={p}
                type="button"
                onClick={() => escolherPct(p)}
                disabled={isPending}
                className={`rounded-md border px-2 py-1 text-left hover:bg-amber-100 disabled:opacity-50 ${
                  desconto === p ? 'border-amber-500 bg-amber-100' : 'border-zinc-300 bg-zinc-50'
                }`}
              >
                <span className="font-semibold text-zinc-900">{p}%</span>
                {totalPara(p) != null && (
                  <span className="block text-[10px] text-zinc-600">
                    ≈ {formatBRL(totalPara(p)!)} ({(((result!.total_edital_com_bdi - totalPara(p)!) / result!.total_edital_com_bdi) * 100).toFixed(2)}% no total)
                  </span>
                )}
              </button>
            ))}
          </div>
          <div className="flex flex-wrap items-center gap-2 pt-1">
            <label htmlFor="valor-alvo" className="text-zinc-700">Chegar a um valor (ex.: lance final):</label>
            <input
              id="valor-alvo"
              type="text"
              inputMode="decimal"
              value={valorAlvoStr}
              onChange={(e) => setValorAlvoStr(e.target.value)}
              placeholder="R$"
              className="w-36 rounded border border-zinc-300 px-2 py-1"
            />
            <button type="button" onClick={() => handleCalc(desconto, valorAlvo)} disabled={isPending || !valorAlvoValido}
              className="rounded-md border border-amber-500 bg-amber-100 px-2 py-1 font-medium text-amber-900 hover:bg-amber-200 disabled:opacity-50">
              Calcular para este valor
            </button>
          </div>
          {!result && <p className="text-[10px] text-zinc-500">Clique num percentual para calcular; depois aparecem os totais de cada sugestão.</p>}
        </div>
      )}

      {precisaAceite && (
        <label className="flex cursor-pointer items-start gap-2 rounded-md border border-amber-300 bg-white p-3 text-xs">
          <input
            type="checkbox"
            checked={aceitarMo}
            onChange={(e) => setAceitarMo(e.target.checked)}
            disabled={isPending}
            className="mt-0.5 h-4 w-4"
          />
          <span className="text-amber-900">
            <strong>{result?.itens_mo_estimada} item(ns)</strong> não têm decomposição e usam % de mão de
            obra estimado pela média do banco. Confirmo que revisei e aceito essa estimativa para esta proposta.
          </span>
        </label>
      )}

      {isAdmin && result && (
        <div className="ds-card space-y-2 p-3 text-xs">
          <label className="flex items-center gap-2 font-medium text-zinc-800">
            <input type="checkbox" checked={usarOverride} onChange={(e) => setUsarOverride(e.target.checked)} />
            Usar um valor diferente do calculado (somente administrador, fica registrado)
          </label>
          {usarOverride && (
            <div className="grid grid-cols-1 gap-2 md:grid-cols-3">
              <input
                type="text"
                inputMode="decimal"
                value={overrideStr}
                onChange={(e) => setOverrideStr(e.target.value)}
                placeholder="Valor final (R$)"
                className="rounded border border-zinc-300 px-2 py-1"
              />
              <input
                type="text"
                value={motivoOverride}
                onChange={(e) => setMotivoOverride(e.target.value)}
                placeholder="Motivo (mín. 10 caracteres)"
                className="rounded border border-zinc-300 px-2 py-1 md:col-span-2"
              />
              {!overrideValido && (
                <p className="text-red-700 md:col-span-3">
                  Valor deve ser maior que zero e no máximo {formatBRL(totalInicial ?? totalEdital)}, com motivo.
                </p>
              )}
            </div>
          )}
        </div>
      )}

      {error && (
        <div className="whitespace-pre-line rounded-md bg-red-50 p-3 text-sm text-red-800">
          {error}
          {errorUrl && (
            <a href={errorUrl} target="_blank" rel="noreferrer" className="mt-2 block font-medium underline">
              Abrir a cópia no Orçafascio
            </a>
          )}
        </div>
      )}
      {aviso && <div className="rounded-md bg-emerald-50 p-3 text-sm text-emerald-900">{aviso}</div>}

      <div className="flex flex-wrap items-center gap-2">
        <button
          onClick={() => handleCalc()}
          disabled={isPending || !descontoValido || !orcamentoBaseId}
          className="ds-btn ds-btn-p"
        >
          {isPending ? 'Processando…' : 'Calcular proposta'}
        </button>
        <button
          onClick={handleExportCsv}
          disabled={isPending || !result}
          className="rounded-md border border-amber-300 bg-white px-3 py-2 text-sm font-medium text-amber-900 hover:bg-amber-100 disabled:opacity-50"
        >
          Baixar CSV
        </button>
        {podeEditar && (
          <button
            onClick={handleCadastrar}
            disabled={isPending || !mostrarProposta || !orcamentoBaseId || !overrideValido}
            title={!orcamentoBaseId ? 'Cadastre o orçamento base primeiro' : undefined}
            className="ds-btn ds-btn-p"
          >
            Gerar proposta no Orçafascio
          </button>
        )}
      </div>

      {(cadastro || ultimaProposta) && (
        <div className="space-y-2 rounded-md border border-purple-300 bg-purple-50 p-4 text-sm">
          {cadastro ? (
            <p className="font-semibold text-purple-900">Proposta criada e conferida no Orçafascio.</p>
          ) : ultimaProposta?.status === 'verificada' ? (
            <p className="font-semibold text-purple-900">Última proposta: conferida no Orçafascio.</p>
          ) : ultimaProposta?.status === 'falhou' ? (
            <p className="font-semibold text-red-900">
              Última tentativa falhou: {ultimaProposta.motivo_falha ?? 'sem detalhe'}
              {ultimaProposta.budget_id && (
                <> — apague a cópia {ultimaProposta.budget_id} no Orçafascio antes de tentar de novo.</>
              )}
            </p>
          ) : (
            <p className="font-semibold text-amber-900">Última tentativa ainda em andamento ou interrompida.</p>
          )}
          {(cadastro?.budget_url ?? ultimaProposta?.url_final ??
            (ultimaProposta?.budget_id ? `https://app.orcafascio.com/orc/orcamentos/${ultimaProposta.budget_id}` : null)) && (
            <a
              href={(cadastro?.budget_url ?? ultimaProposta?.url_final ??
                `https://app.orcafascio.com/orc/orcamentos/${ultimaProposta?.budget_id}`) as string}
              target="_blank"
              rel="noreferrer"
              className="block rounded-md bg-white px-3 py-2 text-xs text-purple-800 underline hover:bg-purple-100"
            >
              {ultimaProposta?.status === 'falhou' && !cadastro ? 'Abrir a cópia no Orçafascio' : 'Abrir a proposta no Orçafascio'}
            </a>
          )}
          {(cadastro?.valor_aplicado ?? ultimaProposta?.valor_aplicado) != null && (
            <p className="text-xs text-purple-800">
              Valor no Orçafascio: <strong>{formatBRL((cadastro?.valor_aplicado ?? ultimaProposta?.valor_aplicado) as number)}</strong>
            </p>
          )}
          {propostaVerificada && podeAprovar && !fuiEuQueGerei && (
            <button
              onClick={handleAprovar}
              disabled={isPending}
              className="ds-btn ds-btn-p"
            >
              Aprovar proposta
            </button>
          )}
          {propostaVerificada && fuiEuQueGerei && (
            <p className="text-xs text-purple-800">
              A aprovação precisa ser feita por outro usuário (administrador ou aprovador).
            </p>
          )}
          {cadastro?.warnings && cadastro.warnings.length > 0 && (
            <ul className="list-disc pl-4 text-[11px] text-amber-900">
              {cadastro.warnings.map((w, i) => <li key={i}>{w}</li>)}
            </ul>
          )}
        </div>
      )}

      {mostrarProposta && (
        <div className="space-y-3 rounded-md border border-amber-200 bg-white p-4 text-sm">
          <div className="grid grid-cols-2 gap-x-4 gap-y-2 text-xs md:grid-cols-4">
            <div>
              <div className="text-zinc-500">MO preservada (c/ BDI)</div>
              <div className="font-medium text-zinc-900">{formatBRL(result.custo_mo_preservado)}</div>
            </div>
            <div>
              <div className="text-zinc-500">Parcela descontável (c/ BDI)</div>
              <div className="font-medium text-zinc-900">{formatBRL(result.custo_outros_descontavel)}</div>
            </div>
            <div>
              <div className="text-zinc-500">Desconto solicitado</div>
              <div className="font-medium text-zinc-900">{result.desconto_solicitado_pct.toFixed(2)}%</div>
            </div>
            <div>
              <div className="text-zinc-500">Desconto efetivo (global)</div>
              <div className="font-medium text-emerald-700">{result.desconto_efetivo_global_pct.toFixed(2)}%</div>
            </div>
          </div>

          {result.alertas.length > 0 && (
            <ul className="list-disc rounded bg-amber-50 p-2 pl-6 text-xs text-amber-900">
              {result.alertas.map((a, i) => <li key={i}>{a}</li>)}
            </ul>
          )}

          <details open={showTable} onToggle={(e) => setShowTable((e.target as HTMLDetailsElement).open)}>
            <summary className="cursor-pointer text-xs font-medium text-zinc-700">
              Detalhamento item a item ({result.itens.length} itens)
            </summary>
            <div className="mt-3 overflow-x-auto">
              <table className="min-w-full text-[11px]">
                <thead className="bg-zinc-50 text-left text-zinc-600">
                  <tr>
                    <th className="px-2 py-1.5 font-medium">Item</th>
                    <th className="px-2 py-1.5 font-medium">Descrição</th>
                    <th className="px-2 py-1.5 font-medium">Fonte</th>
                    <th className="px-2 py-1.5 text-right font-medium">Qtd</th>
                    <th className="px-2 py-1.5 text-right font-medium">PU inicial</th>
                    <th className="px-2 py-1.5 text-right font-medium">Total inicial</th>
                    <th className="px-2 py-1.5 text-right font-medium">% MO</th>
                    <th className="px-2 py-1.5 text-right font-medium">PU proposta</th>
                    <th className="px-2 py-1.5 text-right font-medium">Total proposta</th>
                    <th className="px-2 py-1.5 text-right font-medium">Desc. ef.</th>
                  </tr>
                </thead>
                <tbody className="divide-y divide-zinc-100">
                  {result.itens.map((it, i) => (
                    <tr key={it.id ?? `${it.item_codigo}-${i}`}>
                      <td className="px-2 py-1 font-mono text-zinc-700">{it.item_codigo}</td>
                      <td className="max-w-xs truncate px-2 py-1 text-zinc-800" title={it.descricao ?? ''}>{it.descricao}</td>
                      <td className="px-2 py-1">
                        <span className={`inline-block rounded px-1.5 py-0.5 text-[10px] font-medium ${
                          it.metodo_mo === 'exato_propria'
                            ? 'bg-emerald-100 text-emerald-800'
                            : it.metodo_mo === 'estimado_banco'
                              ? 'bg-amber-100 text-amber-800'
                              : 'bg-zinc-100 text-zinc-700'
                        }`} title={it.obs}>
                          {it.fonte ?? '—'}
                        </span>
                      </td>
                      <td className="px-2 py-1 text-right">{it.quantidade.toLocaleString('pt-BR', { maximumFractionDigits: 4 })}</td>
                      <td className="px-2 py-1 text-right">{formatBRL(it.pu_edital_com_bdi)}</td>
                      <td className="px-2 py-1 text-right">{formatBRL(it.total_edital)}</td>
                      <td className="px-2 py-1 text-right text-zinc-600">{it.pct_mo.toFixed(1)}%</td>
                      <td className="px-2 py-1 text-right">{formatBRL(it.pu_proposta_com_bdi)}</td>
                      <td className="px-2 py-1 text-right font-medium text-emerald-700">{formatBRL(it.total_proposta)}</td>
                      <td className="px-2 py-1 text-right text-zinc-600">{it.desconto_efetivo_item_pct.toFixed(2)}%</td>
                    </tr>
                  ))}
                </tbody>
                <tfoot className="bg-zinc-50 font-medium">
                  <tr>
                    <td className="px-2 py-1.5" colSpan={5}>TOTAL</td>
                    <td className="px-2 py-1.5 text-right">{formatBRL(result.total_edital_com_bdi)}</td>
                    <td className="px-2 py-1.5" colSpan={2}></td>
                    <td className="px-2 py-1.5 text-right text-emerald-700">{formatBRL(result.total_proposta_com_bdi)}</td>
                    <td className="px-2 py-1.5 text-right text-emerald-700">{result.desconto_efetivo_global_pct.toFixed(2)}%</td>
                  </tr>
                </tfoot>
              </table>
              <p className="mt-2 text-[10px] text-zinc-500">
                % MO = mão de obra do item no Orçafascio (fica igual na proposta, exceto com desconto linear).
              </p>
            </div>
          </details>
        </div>
      )}
    </section>
  );
}
