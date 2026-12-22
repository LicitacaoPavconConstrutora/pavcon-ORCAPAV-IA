-- =============================================================================
-- Extração por blocos de páginas
-- =============================================================================
-- Causa do caso Igarapé São Joaquim (R$ 40,1 mi extraído como R$ 21,2 mi): o
-- PDF inteiro ia numa chamada só ao Gemini, que batia no teto de 65.536
-- tokens de saída e era cortado no meio do grupo 2.2; a continuação nunca
-- rodava (exigia < 260 s e a chamada levava 307–361 s).
--
-- Agora o PDF é dividido em blocos de páginas, cada bloco é uma chamada
-- independente (com estado aqui), a Edge Function se reinvoca até terminar,
-- e um bloco cortado por limite de tokens é dividido em dois e refeito.
-- =============================================================================

CREATE TABLE IF NOT EXISTS public.extracao_blocos (
  id              BIGSERIAL PRIMARY KEY,
  extracao_id     UUID NOT NULL REFERENCES public.extracoes_ocr(id) ON DELETE CASCADE,
  arquivo_id      UUID NOT NULL,
  arquivo_ordem   INT NOT NULL,
  pagina_inicio   INT NOT NULL CHECK (pagina_inicio >= 1),
  pagina_fim      INT NOT NULL,
  total_paginas   INT NOT NULL,
  status          TEXT NOT NULL DEFAULT 'pendente'
                  CHECK (status IN ('pendente', 'processando', 'ok', 'dividido', 'parcial', 'falha')),
  tentativas      INT NOT NULL DEFAULT 0,
  cabecalho       JSONB,
  itens           JSONB,
  composicoes     JSONB,
  finish_reason   TEXT,
  tokens_input    INT,
  tokens_output   INT,
  tokens_thinking INT,
  custo_usd       NUMERIC(10, 4),
  erro            TEXT,
  iniciado_em     TIMESTAMPTZ,
  concluido_em    TIMESTAMPTZ,
  criado_em       TIMESTAMPTZ NOT NULL DEFAULT now(),
  CHECK (pagina_fim >= pagina_inicio)
);
CREATE INDEX IF NOT EXISTS idx_extracao_blocos_extracao
  ON public.extracao_blocos (extracao_id, status);
ALTER TABLE public.extracao_blocos ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS extracao_blocos_leitura ON public.extracao_blocos;
CREATE POLICY extracao_blocos_leitura ON public.extracao_blocos
  FOR SELECT TO authenticated USING (is_active_user());
REVOKE INSERT, UPDATE, DELETE, TRUNCATE ON public.extracao_blocos FROM anon, authenticated;

ALTER TABLE public.extracoes_ocr
  ADD COLUMN IF NOT EXISTS heartbeat_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS progresso JSONB,
  ADD COLUMN IF NOT EXISTS validacao JSONB;

-- Reserva atômica do próximo bloco pendente (vários workers em paralelo).
-- Blocos presos em 'processando' há mais de p_travado_min voltam para a fila.
CREATE OR REPLACE FUNCTION public.reservar_bloco_extracao(
  p_extracao_id UUID,
  p_travado_min INT DEFAULT 7
) RETURNS public.extracao_blocos
LANGUAGE plpgsql SET search_path = public
AS $$
DECLARE
  v public.extracao_blocos;
BEGIN
  UPDATE extracao_blocos
     SET status = 'pendente'
   WHERE extracao_id = p_extracao_id
     AND status = 'processando'
     AND iniciado_em < now() - make_interval(mins => p_travado_min);

  UPDATE extracao_blocos b
     SET status = 'processando', iniciado_em = now(), tentativas = b.tentativas + 1
   WHERE b.id = (
     SELECT id FROM extracao_blocos
      WHERE extracao_id = p_extracao_id AND status = 'pendente'
      ORDER BY arquivo_ordem, pagina_inicio
      LIMIT 1
      FOR UPDATE SKIP LOCKED)
  RETURNING b.* INTO v;

  UPDATE extracoes_ocr SET heartbeat_em = now() WHERE id = p_extracao_id;
  RETURN v;
END;
$$;
REVOKE ALL ON FUNCTION public.reservar_bloco_extracao(UUID, INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.reservar_bloco_extracao(UUID, INT) TO service_role;

-- Watchdog: conta a partir do último sinal de vida, não da criação (uma
-- extração em blocos pode levar mais de 15 min e estar saudável).
CREATE OR REPLACE FUNCTION destravar_extracoes_travadas(p_limite_minutos INT DEFAULT 15)
RETURNS INT
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_licitacoes UUID[];
  v_total INT := 0;
BEGIN
  WITH travadas AS (
    UPDATE extracoes_ocr
       SET status = 'falha',
           concluido_em = now(),
           erro_detalhe = left(
             coalesce(erro_detalhe || ' | ', '') ||
             '[watchdog] Sem sinal de vida há mais de ' || p_limite_minutos ||
             ' min — o worker da Edge Function foi encerrado antes de gravar o resultado. ' ||
             'Reextraia; os blocos já concluídos ficam registrados em extracao_blocos.', 2000)
     WHERE status = 'processando'
       AND coalesce(heartbeat_em, created_at) < now() - make_interval(mins => p_limite_minutos)
    RETURNING licitacao_id
  )
  SELECT array_agg(DISTINCT licitacao_id), count(*)
    INTO v_licitacoes, v_total
    FROM travadas;

  IF v_licitacoes IS NOT NULL THEN
    UPDATE licitacoes
       SET status = 'erro'
     WHERE id = ANY(v_licitacoes)
       AND status IN ('extraindo', 'aguardando_extracao');
  END IF;

  RETURN coalesce(v_total, 0);
END;
$$;
REVOKE ALL ON FUNCTION destravar_extracoes_travadas(INT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION destravar_extracoes_travadas(INT) TO service_role;

-- Garante que só UMA invocação consolida a extração (várias podem terminar juntas).
CREATE OR REPLACE FUNCTION public.iniciar_consolidacao_extracao(p_extracao_id UUID)
RETURNS TIMESTAMPTZ
LANGUAGE sql SET search_path = public
AS $$
  UPDATE extracoes_ocr
     SET progresso = coalesce(progresso, '{}'::jsonb) || '{"fase":"consolidando"}'::jsonb,
         heartbeat_em = now()
   WHERE id = p_extracao_id
     AND status = 'processando'
     AND coalesce(progresso ->> 'fase', '') <> 'consolidando'
  RETURNING created_at;
$$;
REVOKE ALL ON FUNCTION public.iniciar_consolidacao_extracao(UUID) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.iniciar_consolidacao_extracao(UUID) TO service_role;
