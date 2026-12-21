// Factories de clientes Supabase para Edge Functions.
//
// - `getServiceRoleClient()`: bypassa RLS. Use para escritas e leituras
//   internas (Vault, sessoes, audit log).
// - `getUserClient(req)`: cliente que herda o JWT do chamador. Use para
//   verificar autenticação e respeitar RLS quando ler dados do usuário.

import {
  createClient,
  type SupabaseClient,
} from 'https://esm.sh/@supabase/supabase-js@2.45.4';

const SUPABASE_URL = Deno.env.get('SUPABASE_URL') ?? '';
const SUPABASE_ANON_KEY = Deno.env.get('SUPABASE_ANON_KEY') ?? '';
const SUPABASE_SERVICE_ROLE_KEY =
  Deno.env.get('SUPABASE_SERVICE_ROLE_KEY') ?? '';

if (!SUPABASE_URL || !SUPABASE_SERVICE_ROLE_KEY) {
  console.warn(
    '[supabase] SUPABASE_URL ou SUPABASE_SERVICE_ROLE_KEY ausentes — Edge Function não vai funcionar.',
  );
}

/**
 * Cliente service-role. Passe `ator` (id do usuário que pediu a operação) e
 * `traceId`: vão nos headers x-pavcon-ator / x-pavcon-trace, que os triggers
 * de auditoria (orcamento_eventos) gravam como autor da mudança.
 */
export function getServiceRoleClient(ator?: string | null, traceId?: string | null): SupabaseClient {
  const headers: Record<string, string> = {};
  if (ator) headers['x-pavcon-ator'] = ator;
  if (traceId) headers['x-pavcon-trace'] = traceId;
  return createClient(SUPABASE_URL, SUPABASE_SERVICE_ROLE_KEY, {
    auth: { autoRefreshToken: false, persistSession: false },
    global: { headers },
  });
}

export function getUserClient(req: Request): SupabaseClient {
  const authHeader = req.headers.get('Authorization') ?? '';
  return createClient(SUPABASE_URL, SUPABASE_ANON_KEY, {
    global: { headers: { Authorization: authHeader } },
    auth: { autoRefreshToken: false, persistSession: false },
  });
}

export async function requireAuthenticatedUser(req: Request) {
  const userClient = getUserClient(req);
  const {
    data: { user },
    error,
  } = await userClient.auth.getUser();
  if (error || !user) {
    throw new HttpError(401, 'Não autenticado');
  }
  return user;
}

export type PapelUsuario = 'admin' | 'orcamentista' | 'aprovador' | 'visualizador';

export interface UsuarioAtivo {
  id: string;
  email: string | null;
  role: PapelUsuario;
}

/**
 * Exige usuário autenticado, com perfil ativo e (opcional) um dos papéis.
 * O papel vem de `profiles.role`, nunca do corpo da requisição.
 */
export async function requireActiveUser(
  req: Request,
  papeis?: PapelUsuario[],
): Promise<UsuarioAtivo> {
  const user = await requireAuthenticatedUser(req);
  const admin = getServiceRoleClient();
  const { data: perfil, error } = await admin
    .from('profiles')
    .select('role, ativo')
    .eq('id', user.id)
    .maybeSingle();
  if (error || !perfil) throw new HttpError(403, 'Perfil não encontrado.');
  if (!perfil.ativo) throw new HttpError(403, 'Usuário inativo.');
  const role = String(perfil.role) as PapelUsuario;
  if (papeis && !papeis.includes(role)) {
    throw new HttpError(403, 'Seu perfil não tem permissão para esta operação.');
  }
  return { id: user.id, email: user.email ?? null, role };
}

/**
 * Editor (admin/orcamentista) só mexe na licitação que criou; admin em todas.
 * Espelha a policy de UPDATE de `licitacoes`.
 */
export function assertPodeEditarLicitacao(
  usuario: UsuarioAtivo,
  licitacao: { criado_por?: string | null },
): void {
  if (usuario.role === 'admin') return;
  if (usuario.role === 'orcamentista' && licitacao.criado_por === usuario.id) return;
  throw new HttpError(403, 'Você não tem permissão para alterar esta licitação.');
}

export class HttpError extends Error {
  constructor(
    public status: number,
    message: string,
    public details?: unknown,
  ) {
    super(message);
    this.name = 'HttpError';
  }
}
