import { NextResponse } from 'next/server';

// Health check — confirma quais env vars estão setadas em runtime
// sem expor os valores. Útil pra debugar 500 silencioso na Vercel.

export const dynamic = 'force-dynamic';
export const runtime = 'nodejs';

export async function GET() {
  const required = [
    'NEXT_PUBLIC_SUPABASE_URL',
    'NEXT_PUBLIC_SUPABASE_ANON_KEY',
    'SUPABASE_SERVICE_ROLE_KEY',
  ];
  const status = required.map((name) => ({
    name,
    set: Boolean(process.env[name]),
  }));
  const allSet = status.every((s) => s.set);
  return NextResponse.json(
    {
      ok: allSet, env: status, runtime: 'nodejs', nextVersion: '16',
      // Identifica a publicação no ar: a tela compara com a que carregou e se
      // recarrega quando há versão nova (ver components/versao-nova.tsx).
      versao: process.env.VERCEL_DEPLOYMENT_ID ?? process.env.VERCEL_GIT_COMMIT_SHA ?? null,
    },
    { status: allSet ? 200 : 500, headers: { 'Cache-Control': 'no-store' } },
  );
}
