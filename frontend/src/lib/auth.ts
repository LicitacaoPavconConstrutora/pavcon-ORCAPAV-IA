import { redirect } from 'next/navigation';
import { createClient } from './supabase/server';
import { createAdminClient } from './supabase/admin';

// O papel do usuário vem de `profiles.role` (mesma fonte que as policies RLS
// e as RPCs do banco usam). Antes era a variável ADMIN_EMAILS, que podia
// divergir do banco.

export type Papel = 'admin' | 'orcamentista' | 'aprovador' | 'visualizador';
export const PAPEIS: Papel[] = ['admin', 'orcamentista', 'aprovador', 'visualizador'];
export const PAPEIS_EDITORES: Papel[] = ['admin', 'orcamentista'];

export interface UsuarioAtual {
  id: string;
  email: string | null;
  role: Papel;
  ativo: boolean;
}

export class ErroAutorizacao extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'ErroAutorizacao';
  }
}

/** Usuário logado + perfil. null se não logado ou sem perfil. */
export async function getUsuarioAtual(): Promise<UsuarioAtual | null> {
  const supabase = await createClient();
  const { data: { user } } = await supabase.auth.getUser();
  if (!user) return null;
  const { data: perfil } = await createAdminClient()
    .from('profiles')
    .select('role, ativo')
    .eq('id', user.id)
    .maybeSingle();
  if (!perfil) return null;
  return {
    id: user.id,
    email: user.email ?? null,
    role: String(perfil.role) as Papel,
    ativo: perfil.ativo === true,
  };
}

/**
 * Exige usuário logado, ativo e (opcional) com um dos papéis. Para Server
 * Actions que devolvem `{ error }`: lança ErroAutorizacao com mensagem pronta.
 */
export async function exigirPapel(papeis?: Papel[]): Promise<UsuarioAtual> {
  const u = await getUsuarioAtual();
  if (!u) throw new ErroAutorizacao('Não autenticado.');
  if (!u.ativo) throw new ErroAutorizacao('Usuário inativo.');
  if (papeis && !papeis.includes(u.role)) {
    throw new ErroAutorizacao('Seu perfil não tem permissão para esta operação.');
  }
  return u;
}

/** Editor mexe só na licitação que criou; admin em todas (igual à policy RLS). */
export function podeEditarLicitacao(
  u: UsuarioAtual,
  licitacao: { criado_por?: string | null },
): boolean {
  if (!u.ativo) return false;
  if (u.role === 'admin') return true;
  return u.role === 'orcamentista' && licitacao.criado_por === u.id;
}

/**
 * Exige permissão de edição numa licitação. Carrega `criado_por` pelo
 * service-role (a checagem é nossa, não da RLS).
 */
export async function exigirEdicaoLicitacao(licitacaoId: string): Promise<UsuarioAtual> {
  const u = await exigirPapel(PAPEIS_EDITORES);
  const { data: lic } = await createAdminClient()
    .from('licitacoes')
    .select('criado_por')
    .eq('id', licitacaoId)
    .maybeSingle();
  if (!lic) throw new ErroAutorizacao('Licitação não encontrada.');
  if (!podeEditarLicitacao(u, lic)) {
    throw new ErroAutorizacao('Você não tem permissão para alterar esta licitação.');
  }
  return u;
}

export function isAdminRole(role: string | null | undefined): boolean {
  return role === 'admin';
}

// Guarda de rota — chama no início de Server Components/Actions admin.
// Se não logado, manda pro login. Se logado mas não admin, manda pro dashboard.
export async function requireAdmin(): Promise<UsuarioAtual> {
  const u = await getUsuarioAtual();
  if (!u) {
    redirect('/login');
  }
  if (!u.ativo || u.role !== 'admin') {
    redirect(
      `/dashboard?error=${encodeURIComponent('Acesso restrito a administradores')}`,
    );
  }
  return u;
}
