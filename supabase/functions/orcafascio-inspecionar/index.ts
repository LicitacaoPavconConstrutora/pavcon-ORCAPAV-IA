// =============================================================================
// Edge Function: orcafascio-inspecionar (SOMENTE LEITURA)
// =============================================================================
// Lê páginas do Orçafascio com a sessão web já cadastrada, para diagnóstico:
// conferir o que de fato ficou num orçamento depois de um cadastro, achar os
// endpoints que a interface usa para listar itens, etc.
//
// Segurança:
// - Só GET. Caminhos que alteram dados (copiar, excluir, ajustar, update...)
//   são recusados, mesmo sendo GET.
// - Acesso por token de uso temporário: o chamador manda x-diag-token; a
//   função compara o SHA-256 com public.diag_tokens (não expirado). Sem
//   token válido → 403. A tabela não é exposta a anon/authenticated.
// - A senha nunca sai da função (login pelo helper com Vault).
// =============================================================================

import { handleCorsPreflight } from '../_shared/cors.ts';
import { errorResponse, jsonResponse } from '../_shared/json.ts';
import { getServiceRoleClient } from '../_shared/supabase.ts';
import { authenticateOrcafascioWeb } from '../_shared/orcafascio-web.ts';

const BASE = 'https://app.orcafascio.com';
const PREFIXOS = ['/orc/', '/v2023/', '/bud/'];
const PROIBIDO = /(destroy|delete|excluir|remov|copiar|ajust|update|sincron|import|create|new_passo|logout|duplicar|apagar|lixeira|restaur|salvar|save|enviar)/i;

async function sha256(s: string): Promise<string> {
  const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(s));
  return Array.from(new Uint8Array(buf)).map((b) => b.toString(16).padStart(2, '0')).join('');
}

Deno.serve(async (req) => {
  const cors = handleCorsPreflight(req);
  if (cors) return cors;
  if (req.method !== 'POST') return errorResponse(405, 'Use POST.');

  const admin = getServiceRoleClient('diagnostico-orcafascio');
  const token = req.headers.get('x-diag-token') ?? '';
  if (token.length < 32) return errorResponse(403, 'Proibido.');
  const { data: tok } = await admin
    .from('diag_tokens')
    .select('id')
    .eq('token_hash', await sha256(token))
    .gt('expira_em', new Date().toISOString())
    .maybeSingle();
  if (!tok) return errorResponse(403, 'Proibido.');

  let body: { path?: string; grep?: string; max?: number; credential_id?: string };
  try { body = await req.json(); } catch { return errorResponse(400, 'JSON inválido.'); }
  const path = String(body.path ?? '');
  if (!PREFIXOS.some((p) => path.startsWith(p)) || PROIBIDO.test(path) || path.includes('..')) {
    return errorResponse(400, 'Caminho não permitido (só leitura em /orc, /v2023, /bud).');
  }

  const { data: cred } = await admin
    .from('api_credentials')
    .select('id')
    .eq('provider', 'orcafascio')
    .eq('ativo', true)
    .eq('escopo', 'organizacional')
    .eq('metadata->>auth_type', 'web')
    .limit(1)
    .maybeSingle();
  if (!cred) return errorResponse(422, 'Sem credencial web do Orçafascio.');
  const { data: adm } = await admin.from('profiles').select('id').eq('role', 'admin').eq('ativo', true).limit(1).maybeSingle();
  const callerUserId = (adm?.id as string) ?? '';

  const buscar = async (forceRefresh: boolean) => {
    const sess = await authenticateOrcafascioWeb(admin, cred.id, { callerUserId, forceRefresh, traceId: 'diag' });
    let url = `${BASE}${path}`;
    const passos: Array<{ url: string; status: number; location: string | null }> = [];
    for (let i = 0; i < 5; i++) {
      const r = await fetch(url, {
        method: 'GET',
        redirect: 'manual',
        headers: {
          Cookie: sess.cookie_header,
          Accept: 'text/html,application/json,*/*',
          'User-Agent': 'pavcon-licitacoes/0.1 (diagnostico)',
          'X-Requested-With': url.includes('.json') ? 'XMLHttpRequest' : '',
        },
      });
      const location = r.headers.get('location');
      passos.push({ url, status: r.status, location });
      if (r.status >= 300 && r.status < 400 && location) {
        await r.body?.cancel();
        const prox = new URL(location, url);
        if (prox.host !== new URL(BASE).host || PROIBIDO.test(prox.pathname)) {
          return { passos, status: r.status, login: prox.pathname.includes('/login'), texto: '', tipo: '' };
        }
        if (prox.pathname.includes('/login')) return { passos, status: r.status, login: true, texto: '', tipo: '' };
        url = prox.toString();
        continue;
      }
      return { passos, status: r.status, login: false, texto: await r.text(), tipo: r.headers.get('content-type') ?? '' };
    }
    return { passos, status: 0, login: false, texto: '', tipo: '' };
  };

  try {
    let res = await buscar(false);
    if (res.login) res = await buscar(true);
    const max = Math.min(Math.max(Number(body.max ?? 12000), 0), 60000);
    let trechos: string[] = [];
    if (body.grep) {
      const re = new RegExp(body.grep, 'i');
      trechos = res.texto.split('\n').filter((l) => re.test(l)).slice(0, 300).map((l) => l.trim().slice(0, 400));
    }
    return jsonResponse({
      status: res.status,
      tipo: res.tipo,
      tamanho: res.texto.length,
      passos: res.passos.map((p) => ({ ...p, url: p.url.replace(BASE, '') })),
      trechos,
      corpo: res.texto.slice(0, max),
    });
  } catch (e) {
    return errorResponse(502, e instanceof Error ? e.message : String(e));
  }
});
