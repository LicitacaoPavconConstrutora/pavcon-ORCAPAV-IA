import { AppShell } from '@/components/app-shell';
import { UploadForm } from './upload-form';

export const metadata = { title: 'Novo orçamento — OrçaPav AI' };

export default function NovaLicitacaoPage() {
  return (
    <AppShell
      ativo="nova"
      titulo="Novo orçamento"
      subtitulo="Suba os PDFs do órgão (planilha orçamentária, composições, BDI, leis sociais…). Depois você dispara a extração na próxima tela."
      voltar={{ href: '/dashboard', rotulo: 'Licitações' }}
    >
      <div className="ds-card p-6">
        <UploadForm />
      </div>
    </AppShell>
  );
}
