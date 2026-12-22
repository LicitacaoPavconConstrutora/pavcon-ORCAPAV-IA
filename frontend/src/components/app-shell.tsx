import Image from 'next/image';
import Link from 'next/link';
import { ArrowLeftRight, ChevronLeft, FilePlus, LayoutDashboard, LogOut, Users } from 'lucide-react';
import { getUsuarioAtual } from '@/lib/auth';
import { signOut } from '@/app/login/actions';

export type ItemMenu = 'painel' | 'nova' | 'codigos' | 'usuarios';

interface AppShellProps {
  ativo?: ItemMenu;
  /** Título da página (componente PH do Design System). */
  titulo: React.ReactNode;
  subtitulo?: React.ReactNode;
  /** Ação à direita do título (botão, pílula de status…). */
  acao?: React.ReactNode;
  voltar?: { href: string; rotulo: string };
  /** Largura máxima do conteúdo. */
  largura?: 'normal' | 'larga';
  children: React.ReactNode;
}

const ITENS: { id: ItemMenu; href: string; rotulo: string; icone: typeof Users; admin?: boolean }[] = [
  { id: 'painel', href: '/dashboard', rotulo: 'Licitações', icone: LayoutDashboard },
  { id: 'nova', href: '/licitacoes/nova', rotulo: 'Novo orçamento', icone: FilePlus },
  { id: 'codigos', href: '/dashboard/code-mappings', rotulo: 'Códigos', icone: ArrowLeftRight, admin: true },
  { id: 'usuarios', href: '/dashboard/usuarios', rotulo: 'Usuários', icone: Users, admin: true },
];

/**
 * Casco das telas internas no padrão do SGQ Pavcon: barra lateral azul-marinho
 * de 240px com o logo claro, item ativo em laranja a 18%, e cabeçalho de
 * página (PH) com a barra laranja de 3px.
 */
export async function AppShell({
  ativo,
  titulo,
  subtitulo,
  acao,
  voltar,
  largura = 'normal',
  children,
}: AppShellProps) {
  const usuario = await getUsuarioAtual();
  const isAdmin = usuario?.ativo === true && usuario.role === 'admin';
  const itens = ITENS.filter((i) => !i.admin || isAdmin);

  return (
    <div className="flex min-h-screen">
      <aside
        className="sticky top-0 hidden h-screen w-60 shrink-0 flex-col lg:flex"
        style={{ background: 'var(--degrade-lateral)' }}
      >
        <Link href="/dashboard" className="flex flex-col items-center gap-2 px-6 pb-6 pt-8">
          <Image src="/brand/logo-pavcon.png" alt="Pavcon Construtora" width={108} height={82} priority />
          <span className="ds-micro" style={{ color: 'var(--azul-media)' }}>
            OrçaPav AI
          </span>
        </Link>
        <div className="mx-4 h-px" style={{ background: 'rgba(255,255,255,0.08)' }} />
        <nav className="flex flex-1 flex-col gap-1 px-3 py-4">
          {itens.map((i) => {
            const Icone = i.icone;
            const sel = i.id === ativo;
            return (
              <Link
                key={i.id}
                href={i.href}
                className="flex items-center gap-2 rounded-md px-3 py-2.5 text-[13px] transition-colors"
                style={
                  sel
                    ? { background: 'color-mix(in srgb, var(--marca-laranja) 18%, transparent)', color: 'var(--marca-laranja)', fontWeight: 700 }
                    : { color: 'rgba(255,255,255,0.65)', fontWeight: 500 }
                }
              >
                <Icone size={16} strokeWidth={2} />
                {i.rotulo}
              </Link>
            );
          })}
        </nav>
        <div className="border-t px-4 py-4" style={{ borderColor: 'rgba(255,255,255,0.08)' }}>
          <p className="truncate text-[12px]" style={{ color: 'rgba(255,255,255,0.65)' }} title={usuario?.email ?? ''}>
            {usuario?.email ?? '—'}
          </p>
          <form action={signOut} className="mt-2">
            <button
              type="submit"
              className="flex items-center gap-2 text-[12px] font-bold transition-colors hover:text-white"
              style={{ color: 'rgba(255,255,255,0.65)' }}
            >
              <LogOut size={14} /> Sair
            </button>
          </form>
        </div>
      </aside>

      <div className="flex min-w-0 flex-1 flex-col">
        {/* Barra superior compacta para telas menores, onde a lateral some. */}
        <div
          className="flex items-center justify-between px-4 py-3 lg:hidden"
          style={{ background: 'var(--degrade-lateral)' }}
        >
          <Link href="/dashboard">
            <Image src="/brand/logo-pavcon.png" alt="Pavcon Construtora" width={53} height={40} />
          </Link>
          <div className="flex items-center gap-3">
            {itens.map((i) => (
              <Link
                key={i.id}
                href={i.href}
                className="text-[12px] font-bold"
                style={{ color: i.id === ativo ? 'var(--marca-laranja)' : 'rgba(255,255,255,0.65)' }}
              >
                {i.rotulo}
              </Link>
            ))}
          </div>
        </div>

        <main className={`mx-auto w-full space-y-6 px-6 py-8 ${largura === 'larga' ? 'max-w-7xl' : 'max-w-5xl'}`}>
          {voltar && (
            <Link href={voltar.href} className="ds-btn ds-btn-g ds-btn-sm -ml-3">
              <ChevronLeft size={14} /> {voltar.rotulo}
            </Link>
          )}
          <header className="flex flex-wrap items-start justify-between gap-4">
            <div className="ds-ph min-w-0">
              <h1 className="ds-ph-titulo">{titulo}</h1>
              {subtitulo && <p className="ds-ph-sub">{subtitulo}</p>}
            </div>
            {acao && <div className="flex shrink-0 items-center gap-2">{acao}</div>}
          </header>
          {children}
        </main>
      </div>
    </div>
  );
}
