-- Apoio à função orcafascio-inspecionar (leitura do Orçafascio para
-- diagnóstico). Acesso por token temporário: só o hash fica aqui; o token
-- é gerado fora do banco e inserido com validade curta.
CREATE TABLE IF NOT EXISTS public.diag_tokens (
  id         BIGSERIAL PRIMARY KEY,
  token_hash TEXT NOT NULL UNIQUE,
  motivo     TEXT NOT NULL,
  expira_em  TIMESTAMPTZ NOT NULL,
  criado_em  TIMESTAMPTZ NOT NULL DEFAULT now()
);
ALTER TABLE public.diag_tokens ENABLE ROW LEVEL SECURITY;
REVOKE ALL ON public.diag_tokens FROM anon, authenticated;

-- Cliente HTTP síncrono no banco, restrito ao service_role/postgres.
CREATE EXTENSION IF NOT EXISTS http WITH SCHEMA extensions;
DO $$
DECLARE f record;
BEGIN
  FOR f IN SELECT p.oid::regprocedure AS sig FROM pg_proc p
           JOIN pg_depend d ON d.objid = p.oid JOIN pg_extension e ON e.oid = d.refobjid
           WHERE e.extname = 'http' LOOP
    EXECUTE format('REVOKE ALL ON FUNCTION %s FROM PUBLIC, anon, authenticated', f.sig);
  END LOOP;
END $$;
