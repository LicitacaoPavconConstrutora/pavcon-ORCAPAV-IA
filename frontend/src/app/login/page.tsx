import Image from 'next/image';
import { LoginForm } from './login-form';

export const metadata = { title: 'Entrar — OrçaPav AI' };

export default async function LoginPage({
  searchParams,
}: {
  searchParams: Promise<{
    next?: string;
    reset_sent?: string;
    reset_ok?: string;
    error?: string;
  }>;
}) {
  const params = await searchParams;
  return (
    <main className="flex min-h-screen">
      {/* Painel de marca — mesmo degradê da barra lateral do SGQ */}
      <section
        className="hidden w-[42%] flex-col justify-between p-12 lg:flex"
        style={{ background: 'var(--degrade-lateral)' }}
      >
        <Image src="/brand/logo-pavcon.png" alt="Pavcon Construtora" width={129} height={98} priority />
        <div>
          <p className="ds-micro" style={{ color: 'var(--marca-laranja)' }}>OrçaPav AI</p>
          <h2 className="mt-3 text-[28px] font-extrabold leading-tight tracking-tight text-white">
            Orçamentos de licitação, do edital à proposta.
          </h2>
          <p className="mt-3 max-w-sm text-[13px]" style={{ color: 'var(--azul-media)' }}>
            Extração da planilha do órgão, cadastro no Orçafascio e propostas inicial e readequada.
          </p>
        </div>
        <p className="text-[11px]" style={{ color: 'rgba(255,255,255,0.45)' }}>
          © {new Date().getFullYear()} Pavcon Construtora
        </p>
      </section>

      <section className="flex flex-1 items-center justify-center px-4 py-10">
        <div className="w-full max-w-md">
          <div className="mb-6 flex justify-center lg:hidden">
            <Image src="/brand/logo-pavcon-azul.png" alt="Pavcon Construtora" width={108} height={82} priority />
          </div>

          <div className="ds-card ds-card-orange p-8">
            <div className="ds-ph">
              <h1 className="ds-ph-titulo">Entrar</h1>
              <p className="ds-ph-sub">Use seu e-mail da Pavcon Construtora.</p>
            </div>

            {params.reset_sent && (
              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
                Se o e-mail existir, você vai receber um link para redefinir a senha.
              </div>
            )}
            {params.reset_ok && (
              <div className="mt-4 rounded-md border border-emerald-200 bg-emerald-50 p-3 text-sm text-emerald-800">
                Senha redefinida. Entre com a nova senha.
              </div>
            )}
            {params.error && (
              <div className="mt-4 rounded-md border border-red-200 bg-red-50 p-3 text-sm text-red-800">
                {decodeURIComponent(params.error)}
              </div>
            )}

            <LoginForm next={params.next ?? '/dashboard'} />
          </div>
        </div>
      </section>
    </main>
  );
}
