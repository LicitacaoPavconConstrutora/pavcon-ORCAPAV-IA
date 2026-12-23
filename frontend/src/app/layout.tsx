import type { Metadata } from 'next';
import { Plus_Jakarta_Sans } from 'next/font/google';
import './globals.css';
import { VersaoNova } from '@/components/versao-nova';

// Design System SGQ Pavcon: Plus Jakarta Sans em tudo, pesos 300 a 900.
const jakarta = Plus_Jakarta_Sans({
  subsets: ['latin'],
  weight: ['300', '400', '500', '600', '700', '800'],
  variable: '--font-jakarta',
  display: 'swap',
});

export const metadata: Metadata = {
  title: 'OrçaPav AI',
  description: 'Automação de orçamentos para licitações públicas',
};

export default function RootLayout({
  children,
}: Readonly<{ children: React.ReactNode }>) {
  return (
    <html lang="pt-BR" className={jakarta.variable}>
      <body className="text-zinc-900 antialiased">
        <VersaoNova />
        {children}
      </body>
    </html>
  );
}
