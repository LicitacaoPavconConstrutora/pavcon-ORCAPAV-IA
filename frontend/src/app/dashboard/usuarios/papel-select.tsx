'use client';

import { useState, useTransition } from 'react';
import { updateUserRole } from './actions';

const ROTULO: Record<string, string> = {
  admin: 'Administrador',
  orcamentista: 'Orçamentista',
  aprovador: 'Aprovador',
  visualizador: 'Visualizador',
};

export function PapelSelect({
  userId,
  papel,
  ativo,
  papeis,
  isMe,
}: {
  userId: string;
  papel: string;
  ativo: boolean;
  papeis: string[];
  isMe: boolean;
}) {
  const [role, setRole] = useState(papel);
  const [on, setOn] = useState(ativo);
  const [erro, setErro] = useState<string | null>(null);
  const [isPending, startTransition] = useTransition();

  function salvar(novoRole: string, novoAtivo: boolean) {
    setErro(null);
    startTransition(async () => {
      const r = await updateUserRole(userId, novoRole, novoAtivo);
      if (r.error) {
        setErro(r.error);
        setRole(papel);
        setOn(ativo);
      }
    });
  }

  return (
    <div className="space-y-1">
      <div className="flex items-center gap-2">
        <select
          value={role}
          disabled={isPending || isMe}
          onChange={(e) => { setRole(e.target.value); salvar(e.target.value, on); }}
          className="rounded-md border border-zinc-300 bg-white px-2 py-1 text-xs disabled:opacity-60"
          aria-label="Papel do usuário"
        >
          {papeis.map((p) => (
            <option key={p} value={p}>{ROTULO[p] ?? p}</option>
          ))}
        </select>
        <label className="flex items-center gap-1 text-xs text-zinc-600">
          <input
            type="checkbox"
            checked={on}
            disabled={isPending || isMe}
            onChange={(e) => { setOn(e.target.checked); salvar(role, e.target.checked); }}
          />
          ativo
        </label>
      </div>
      {erro && <p className="text-xs text-red-700">{erro}</p>}
    </div>
  );
}
