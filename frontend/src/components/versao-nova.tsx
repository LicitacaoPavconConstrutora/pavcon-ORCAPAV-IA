'use client';

// =============================================================================
// Recarrega a tela quando sai uma versão nova do OrçaPav
// =============================================================================
// A cada publicação na Vercel, o Next.js troca os identificadores das funções
// do servidor. Uma aba aberta antes da publicação passa a falhar com
// 'Server Action "…" was not found on the server' (Lago Rodrigues, 23/12/2026:
// o agente não rodou por isso). Aqui:
//   1) guarda a versão que estava no ar quando a página abriu (/api/health);
//   2) quando a aba volta a ficar visível, ou a cada 2 min com a aba à vista,
//      confere de novo e recarrega se mudou;
//   3) se alguma chamada falhar com esse erro, recarrega na hora.
// Uma única recarga por versão (sessionStorage), para nunca entrar em laço.
// =============================================================================

import { useEffect } from 'react';

const ERRO_VERSAO = /Server Action .* was not found on the server|Failed to find Server Action/i;

export function ehErroDeVersaoAntiga(msg: unknown): boolean {
  return ERRO_VERSAO.test(String((msg as { message?: string } | null)?.message ?? msg ?? ''));
}

/** Recarrega uma vez quando o erro é de tela desatualizada. Devolve true se vai recarregar. */
export function recarregarSeVersaoAntiga(msg: unknown): boolean {
  if (typeof window === 'undefined' || !ehErroDeVersaoAntiga(msg)) return false;
  const chave = 'orcapav_recarregou_versao';
  const ultima = Number(sessionStorage.getItem(chave) ?? 0);
  if (Date.now() - ultima < 60_000) return false; // já recarregou há pouco
  sessionStorage.setItem(chave, String(Date.now()));
  window.location.reload();
  return true;
}

async function versaoNoAr(): Promise<string | null> {
  try {
    const r = await fetch('/api/health', { cache: 'no-store' });
    const j = (await r.json()) as { versao?: string | null };
    return j.versao ?? null;
  } catch {
    return null;
  }
}

export function VersaoNova() {
  useEffect(() => {
    let inicial: string | null = null;
    let parado = false;
    const conferir = async () => {
      if (parado || document.visibilityState !== 'visible') return;
      const v = await versaoNoAr();
      if (!v) return;
      if (inicial == null) { inicial = v; return; }
      if (v !== inicial) {
        const chave = `orcapav_versao_${v}`;
        if (!sessionStorage.getItem(chave)) {
          sessionStorage.setItem(chave, '1');
          window.location.reload();
        }
      }
    };
    void conferir();
    const t = setInterval(conferir, 120_000);
    const aoVoltar = () => { void conferir(); };
    document.addEventListener('visibilitychange', aoVoltar);
    window.addEventListener('focus', aoVoltar);
    const aoErro = (e: PromiseRejectionEvent | ErrorEvent) => {
      recarregarSeVersaoAntiga('reason' in e ? e.reason : e.error ?? e.message);
    };
    window.addEventListener('unhandledrejection', aoErro);
    window.addEventListener('error', aoErro);
    return () => {
      parado = true;
      clearInterval(t);
      document.removeEventListener('visibilitychange', aoVoltar);
      window.removeEventListener('focus', aoVoltar);
      window.removeEventListener('unhandledrejection', aoErro);
      window.removeEventListener('error', aoErro);
    };
  }, []);
  return null;
}
