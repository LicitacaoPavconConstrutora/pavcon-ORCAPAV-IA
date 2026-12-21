-- =============================================================================
-- Segurança e integridade do módulo de orçamento (auditoria 21/12/2026)
-- =============================================================================
-- Ver docs/AUDITORIA-MODULO-ORCAMENTO.md. Itens cobertos aqui:
--   S1  funções SECURITY DEFINER executáveis por anon
--   S2  view do dashboard ignorando RLS
--   S6  UPDATE em licitacoes sem WITH CHECK + saída livre de 'erro'
--   S7  mapeamentos de código de IA aplicados sem aprovação
--   S8  tabelas do agente graváveis por qualquer autenticado
--   S9  usuário desativado podia se reativar
--   S10 trilha de auditoria apagável
--   F1  classe MAO_DE_OBRA inexistente
--   F4/F5 gravação não transacional e itens "fantasma"
--   F7  sem bloqueio/versão depois da aprovação
--   S15 duas operações simultâneas na mesma licitação
-- Tudo é compatível com as Edge Functions já publicadas (service_role).
-- =============================================================================

-- -----------------------------------------------------------------------------
-- S1. Funções internas: só service_role executa
-- -----------------------------------------------------------------------------
REVOKE ALL ON FUNCTION public.get_orcafascio_token(uuid) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.get_orcafascio_token(uuid) TO service_role;
ALTER FUNCTION public.get_orcafascio_token(uuid) SET search_path = public;

REVOKE ALL ON FUNCTION public.destravar_extracoes_travadas(int) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.destravar_extracoes_travadas(int) TO service_role;

REVOKE ALL ON FUNCTION public.incrementar_reuso_composicao(text) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.incrementar_reuso_composicao(text) TO service_role;
ALTER FUNCTION public.incrementar_reuso_composicao(text) SET search_path = public;

-- Helper de papel: ativo + pode editar orçamento
CREATE OR REPLACE FUNCTION public.is_editor()
RETURNS BOOLEAN
LANGUAGE sql STABLE SECURITY DEFINER SET search_path = public
AS $$
  SELECT EXISTS (
    SELECT 1 FROM profiles
    WHERE id = auth.uid() AND ativo = true AND role IN ('admin', 'orcamentista')
  );
$$;

-- -----------------------------------------------------------------------------
-- S2. View do dashboard respeita RLS de quem consulta
-- -----------------------------------------------------------------------------
-- LEFT JOIN: com security_invoker, quem não é admin não lê profiles de outros
-- usuários; o INNER JOIN antigo esconderia a licitação inteira.
CREATE OR REPLACE VIEW public.vw_dashboard_licitacoes
WITH (security_invoker = true) AS
SELECT
  l.id, l.titulo, l.numero_edital, l.orgao_licitante, l.municipio, l.uf, l.status,
  l.data_abertura, l.valor_total_edital, l.valor_proposta_pavcon,
  l.bdi_referencia_edital, l.bdi_pavcon, l.desconto_percentual,
  p.nome_completo AS criado_por_nome,
  l.created_at, l.fase1_concluida_em, l.finalizada_em,
  (SELECT COUNT(*) FROM licitacao_arquivos WHERE licitacao_id = l.id) AS qtd_arquivos,
  (SELECT COUNT(*) FROM composicoes_extraidas WHERE licitacao_id = l.id) AS qtd_itens_extraidos,
  (SELECT COUNT(*) FROM composicoes_extraidas
    WHERE licitacao_id = l.id AND fonte = 'PROPRIA') AS qtd_composicoes_proprias,
  (l.status IN ('aguardando_revisao_humana', 'fase1_concluida', 'definindo_estrategia')) AS aguarda_acao_humana
FROM licitacoes l
LEFT JOIN profiles p ON p.id = l.criado_por;

REVOKE ALL ON public.vw_dashboard_licitacoes FROM anon;
GRANT SELECT ON public.vw_dashboard_licitacoes TO authenticated, service_role;

-- -----------------------------------------------------------------------------
-- S8. Tabelas do agente: escrita só admin (o app grava via service_role)
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS agente_read_authenticated ON public.agente_diagnosticos;
DROP POLICY IF EXISTS agente_write_admin ON public.agente_diagnosticos;
CREATE POLICY agente_read_ativos ON public.agente_diagnosticos
  FOR SELECT TO authenticated USING (is_active_user());
CREATE POLICY agente_write_admin ON public.agente_diagnosticos
  FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

DROP POLICY IF EXISTS padroes_read_authenticated ON public.agente_padroes_aprendidos;
DROP POLICY IF EXISTS padroes_write_admin ON public.agente_padroes_aprendidos;
CREATE POLICY padroes_read_ativos ON public.agente_padroes_aprendidos
  FOR SELECT TO authenticated USING (is_active_user());
CREATE POLICY padroes_write_admin ON public.agente_padroes_aprendidos
  FOR ALL TO authenticated USING (is_admin()) WITH CHECK (is_admin());

-- -----------------------------------------------------------------------------
-- S9. Usuário não altera o próprio papel nem se reativa
-- -----------------------------------------------------------------------------
DROP POLICY IF EXISTS "Usuário edita próprio perfil" ON public.profiles;
CREATE POLICY "Usuário edita próprio perfil"
  ON public.profiles FOR UPDATE
  USING (id = auth.uid() AND is_active_user())
  WITH CHECK (
    id = auth.uid()
    AND role = (SELECT p.role FROM profiles p WHERE p.id = auth.uid())
    AND ativo = (SELECT p.ativo FROM profiles p WHERE p.id = auth.uid())
  );

DROP POLICY IF EXISTS "Admin pode editar qualquer perfil" ON public.profiles;
CREATE POLICY "Admin pode editar qualquer perfil"
  ON public.profiles FOR UPDATE
  USING (is_admin()) WITH CHECK (is_admin());

-- -----------------------------------------------------------------------------
-- Novo papel: aprovador (aprova proposta; segregação de funções)
-- -----------------------------------------------------------------------------
ALTER TYPE user_role ADD VALUE IF NOT EXISTS 'aprovador';

-- -----------------------------------------------------------------------------
-- F1. Classes de insumo que o cálculo da proposta precisa distinguir
-- -----------------------------------------------------------------------------
ALTER TYPE classe_item_composicao ADD VALUE IF NOT EXISTS 'MAO_DE_OBRA';
ALTER TYPE classe_item_composicao ADD VALUE IF NOT EXISTS 'MATERIAL';
ALTER TYPE classe_item_composicao ADD VALUE IF NOT EXISTS 'SERVICO';

-- -----------------------------------------------------------------------------
-- Colunas novas em licitacoes
-- -----------------------------------------------------------------------------
ALTER TABLE public.licitacoes
  ADD COLUMN IF NOT EXISTS status_anterior licitacao_status,
  ADD COLUMN IF NOT EXISTS revisao_numero INT NOT NULL DEFAULT 1,
  ADD COLUMN IF NOT EXISTS aprovado_por UUID REFERENCES profiles(id),
  ADD COLUMN IF NOT EXISTS aprovado_em TIMESTAMPTZ,
  ADD COLUMN IF NOT EXISTS operacao_em_andamento TEXT,
  ADD COLUMN IF NOT EXISTS operacao_iniciada_em TIMESTAMPTZ;

COMMENT ON COLUMN public.licitacoes.status_anterior IS
  'Status de onde a licitação caiu para erro. Sair de erro só volta para ele ou para um ponto de reentrada.';
COMMENT ON COLUMN public.licitacoes.operacao_em_andamento IS
  'Trava de concorrência (cadastro/proposta/extração). Ver adquirir_operacao().';

-- Limites de valor (NOT VALID: vale para gravações novas, não reprova legado)
ALTER TABLE public.licitacoes
  DROP CONSTRAINT IF EXISTS ck_licitacoes_percentuais,
  ADD CONSTRAINT ck_licitacoes_percentuais CHECK (
    (bdi_referencia_edital IS NULL OR bdi_referencia_edital BETWEEN 0 AND 100)
    AND (bdi_pavcon IS NULL OR bdi_pavcon BETWEEN 0 AND 100)
    AND (desconto_percentual IS NULL OR desconto_percentual BETWEEN 0 AND 100)
    AND (leis_sociais_referencia IS NULL OR leis_sociais_referencia BETWEEN 0 AND 300)
    AND (valor_proposta_pavcon IS NULL OR valor_proposta_pavcon >= 0)
  ) NOT VALID;

ALTER TABLE public.composicoes_extraidas
  DROP CONSTRAINT IF EXISTS ck_composicoes_valores,
  ADD CONSTRAINT ck_composicoes_valores CHECK (
    (quantidade IS NULL OR quantidade >= 0)
    AND (preco_unitario_sem_bdi IS NULL OR preco_unitario_sem_bdi >= 0)
    AND (preco_unitario_com_bdi IS NULL OR preco_unitario_com_bdi >= 0)
    AND (preco_total IS NULL OR preco_total >= 0)
  ) NOT VALID;

ALTER TABLE public.composicao_propria_itens
  DROP CONSTRAINT IF EXISTS ck_propria_itens_valores,
  ADD CONSTRAINT ck_propria_itens_valores CHECK (
    (coeficiente IS NULL OR coeficiente >= 0)
    AND (preco_unitario IS NULL OR preco_unitario >= 0)
  ) NOT VALID;

-- -----------------------------------------------------------------------------
-- S6. Máquina de estados sem "porta dos fundos"
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.validate_licitacao_status_transition()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  valid BOOLEAN := false;
BEGIN
  IF OLD.status = NEW.status THEN
    RETURN NEW;
  END IF;

  -- Terminais
  IF OLD.status = 'arquivada' THEN
    RAISE EXCEPTION 'Licitação arquivada não muda de status.'
      USING HINT = 'Crie uma nova licitação se precisar refazer o orçamento.';
  END IF;
  IF OLD.status = 'finalizado'
     AND NEW.status <> 'arquivada'
     AND coalesce(current_setting('pavcon.nova_revisao', true), '') <> 'on' THEN
    RAISE EXCEPTION 'Proposta aprovada (finalizado) está travada.'
      USING HINT = 'Use "Abrir nova revisão": a revisão aprovada fica guardada e uma nova é criada.';
  END IF;

  IF NEW.status = 'arquivada' THEN
    RETURN NEW;
  END IF;

  -- Entrar em erro guarda de onde veio
  IF NEW.status = 'erro' THEN
    NEW.status_anterior := OLD.status;
    RETURN NEW;
  END IF;

  valid := CASE OLD.status
    -- De erro: volta para onde estava ou para um ponto de reentrada explícito
    WHEN 'erro' THEN
      NEW.status = OLD.status_anterior
      OR NEW.status IN ('rascunho', 'aguardando_extracao', 'aguardando_revisao_humana', 'criando_composicoes_edital')
    WHEN 'rascunho' THEN NEW.status IN ('aguardando_extracao')
    WHEN 'aguardando_extracao' THEN NEW.status IN ('extraindo')
    WHEN 'extraindo' THEN NEW.status IN ('extracao_concluida')
    WHEN 'extracao_concluida' THEN NEW.status IN ('aguardando_revisao_humana', 'criando_composicoes_edital')
    WHEN 'aguardando_revisao_humana' THEN NEW.status IN ('criando_composicoes_edital')
    WHEN 'criando_composicoes_edital' THEN NEW.status IN ('criando_orcamento_base')
    WHEN 'criando_orcamento_base' THEN NEW.status IN ('fase1_concluida')
    WHEN 'fase1_concluida' THEN NEW.status IN ('definindo_estrategia')
    WHEN 'definindo_estrategia' THEN NEW.status IN ('gerando_proposta', 'fase1_concluida')
    WHEN 'gerando_proposta' THEN NEW.status IN ('finalizado', 'fase1_concluida')
    WHEN 'finalizado' THEN NEW.status IN ('aguardando_revisao_humana')  -- só via abrir_nova_revisao()
    ELSE false
  END;

  IF NOT valid THEN
    RAISE EXCEPTION 'Transição de status inválida: % -> %', OLD.status, NEW.status
      USING HINT = 'Verifique a máquina de estados em validate_licitacao_status_transition()';
  END IF;

  IF NEW.status = 'fase1_concluida' AND NEW.fase1_concluida_em IS NULL THEN
    NEW.fase1_concluida_em := now();
  END IF;
  IF NEW.status = 'finalizado' AND NEW.finalizada_em IS NULL THEN
    NEW.finalizada_em := now();
  END IF;
  RETURN NEW;
END;
$$;

-- -----------------------------------------------------------------------------
-- S6. Colunas financeiras e de integração só mudam pelo servidor
-- -----------------------------------------------------------------------------
-- O frontend com a chave do usuário (RLS) só pode mexer em status e dados
-- descritivos. Valores, BDI, desconto, IDs do Orçafascio e aprovação passam
-- obrigatoriamente pelas Server Actions/Edge Functions (service_role), que
-- validam e registram.
CREATE OR REPLACE FUNCTION public.proteger_colunas_licitacao()
RETURNS TRIGGER
LANGUAGE plpgsql
AS $$
DECLARE
  v_role TEXT := coalesce(current_setting('request.jwt.claims', true)::json->>'role', '');
BEGIN
  IF v_role NOT IN ('authenticated', 'anon') THEN
    RETURN NEW;  -- service_role / postgres
  END IF;
  IF NEW.criado_por IS DISTINCT FROM OLD.criado_por
     OR NEW.bdi_referencia_edital IS DISTINCT FROM OLD.bdi_referencia_edital
     OR NEW.leis_sociais_referencia IS DISTINCT FROM OLD.leis_sociais_referencia
     OR NEW.valor_total_edital IS DISTINCT FROM OLD.valor_total_edital
     OR NEW.bdi_pavcon IS DISTINCT FROM OLD.bdi_pavcon
     OR NEW.desconto_percentual IS DISTINCT FROM OLD.desconto_percentual
     OR NEW.valor_proposta_pavcon IS DISTINCT FROM OLD.valor_proposta_pavcon
     OR NEW.proposta_estrategia IS DISTINCT FROM OLD.proposta_estrategia
     OR NEW.orcafascio_orcamento_base_id IS DISTINCT FROM OLD.orcafascio_orcamento_base_id
     OR NEW.orcafascio_orcamento_base_codigo IS DISTINCT FROM OLD.orcafascio_orcamento_base_codigo
     OR NEW.orcafascio_proposta_id IS DISTINCT FROM OLD.orcafascio_proposta_id
     OR NEW.orcafascio_proposta_budget_id IS DISTINCT FROM OLD.orcafascio_proposta_budget_id
     OR NEW.cadastro_resumo IS DISTINCT FROM OLD.cadastro_resumo
     OR NEW.aprovado_por IS DISTINCT FROM OLD.aprovado_por
     OR NEW.aprovado_em IS DISTINCT FROM OLD.aprovado_em
     OR NEW.revisao_numero IS DISTINCT FROM OLD.revisao_numero
     OR NEW.status_anterior IS DISTINCT FROM OLD.status_anterior
     OR NEW.operacao_em_andamento IS DISTINCT FROM OLD.operacao_em_andamento
  THEN
    RAISE EXCEPTION 'Valores do orçamento só podem ser alterados pelo sistema (ação validada no servidor).'
      USING ERRCODE = '42501';
  END IF;
  IF NEW.status IN ('finalizado', 'fase1_concluida', 'criando_orcamento_base')
     AND NEW.status IS DISTINCT FROM OLD.status THEN
    RAISE EXCEPTION 'Mudança para "%" só pelo servidor.', NEW.status USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_proteger_colunas_licitacao ON public.licitacoes;
CREATE TRIGGER trg_proteger_colunas_licitacao
  BEFORE UPDATE ON public.licitacoes
  FOR EACH ROW EXECUTE FUNCTION public.proteger_colunas_licitacao();

DROP POLICY IF EXISTS "Criador ou admin edita licitação" ON public.licitacoes;
CREATE POLICY "Criador ou admin edita licitação"
  ON public.licitacoes FOR UPDATE
  USING (is_editor() AND (criado_por = auth.uid() OR is_admin()))
  WITH CHECK (is_editor() AND (criado_por = auth.uid() OR is_admin()));

DROP POLICY IF EXISTS "Criador da licitação ou admin revisa extração" ON public.extracoes_ocr;
CREATE POLICY "Criador da licitação ou admin revisa extração"
  ON public.extracoes_ocr FOR UPDATE
  USING (is_editor() AND EXISTS (
    SELECT 1 FROM licitacoes l
    WHERE l.id = licitacao_id AND (l.criado_por = auth.uid() OR is_admin())))
  WITH CHECK (is_editor() AND EXISTS (
    SELECT 1 FROM licitacoes l
    WHERE l.id = licitacao_id AND (l.criado_por = auth.uid() OR is_admin())));

-- -----------------------------------------------------------------------------
-- S10. Trilha de auditoria imutável
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.orcamento_eventos (
  id             BIGSERIAL PRIMARY KEY,
  ocorreu_em     TIMESTAMPTZ NOT NULL DEFAULT now(),
  licitacao_id   UUID,          -- sem FK de propósito: sobrevive à exclusão
  usuario_id     UUID,
  papel_db       TEXT,
  acao           TEXT NOT NULL, -- INSERT/UPDATE/DELETE ou ação de negócio
  tabela         TEXT,
  registro_id    TEXT,
  valor_anterior JSONB,
  valor_novo     JSONB,
  motivo         TEXT,
  trace_id       TEXT
);
CREATE INDEX IF NOT EXISTS idx_orcamento_eventos_licitacao
  ON public.orcamento_eventos (licitacao_id, ocorreu_em DESC);

COMMENT ON TABLE public.orcamento_eventos IS
  'Trilha imutável: quem alterou o quê, quando, valor anterior e novo. Sem UPDATE/DELETE para ninguém.';

ALTER TABLE public.orcamento_eventos ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS orcamento_eventos_leitura ON public.orcamento_eventos;
CREATE POLICY orcamento_eventos_leitura ON public.orcamento_eventos
  FOR SELECT TO authenticated USING (is_active_user());
REVOKE UPDATE, DELETE, TRUNCATE ON public.orcamento_eventos FROM PUBLIC, anon, authenticated, service_role;

CREATE OR REPLACE FUNCTION public.bloquear_alteracao_imutavel()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  RAISE EXCEPTION 'Tabela % é somente de inclusão (trilha de auditoria).', TG_TABLE_NAME
    USING ERRCODE = '42501';
END;
$$;

DROP TRIGGER IF EXISTS trg_orcamento_eventos_imutavel ON public.orcamento_eventos;
CREATE TRIGGER trg_orcamento_eventos_imutavel
  BEFORE UPDATE OR DELETE ON public.orcamento_eventos
  FOR EACH ROW EXECUTE FUNCTION public.bloquear_alteracao_imutavel();
DROP TRIGGER IF EXISTS trg_orcamento_eventos_sem_truncate ON public.orcamento_eventos;
CREATE TRIGGER trg_orcamento_eventos_sem_truncate
  BEFORE TRUNCATE ON public.orcamento_eventos
  FOR EACH STATEMENT EXECUTE FUNCTION public.bloquear_alteracao_imutavel();

-- Quem fez: usuário do JWT ou, quando o servidor grava com service_role, o
-- cabeçalho x-pavcon-ator que as Server Actions/Edge Functions enviam.
CREATE OR REPLACE FUNCTION public.pavcon_ator()
RETURNS UUID
LANGUAGE plpgsql STABLE
AS $$
DECLARE
  v TEXT;
BEGIN
  IF auth.uid() IS NOT NULL THEN
    RETURN auth.uid();
  END IF;
  v := current_setting('request.headers', true)::json->>'x-pavcon-ator';
  IF v ~ '^[0-9a-fA-F-]{36}$' THEN
    RETURN v::uuid;
  END IF;
  RETURN NULL;
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

CREATE OR REPLACE FUNCTION public.pavcon_trace()
RETURNS TEXT LANGUAGE plpgsql STABLE AS $$
BEGIN
  RETURN left(current_setting('request.headers', true)::json->>'x-pavcon-trace', 64);
EXCEPTION WHEN others THEN
  RETURN NULL;
END;
$$;

-- Trigger genérico. TG_ARGV[0] = colunas ignoradas (separadas por vírgula).
CREATE OR REPLACE FUNCTION public.trg_registrar_evento()
RETURNS TRIGGER
LANGUAGE plpgsql
SECURITY DEFINER
SET search_path = public
AS $$
DECLARE
  v_old JSONB;
  v_new JSONB;
  v_full JSONB;
  v_ign TEXT[] := string_to_array(coalesce(TG_ARGV[0], ''), ',');
  v_d_old JSONB := '{}'::jsonb;
  v_d_new JSONB := '{}'::jsonb;
  k TEXT;
  v_lic UUID;
BEGIN
  IF TG_OP <> 'INSERT' THEN v_old := to_jsonb(OLD) - v_ign; END IF;
  IF TG_OP <> 'DELETE' THEN v_new := to_jsonb(NEW) - v_ign; END IF;
  v_full := coalesce(v_new, v_old);

  IF TG_OP = 'UPDATE' THEN
    FOR k IN SELECT jsonb_object_keys(v_new) LOOP
      IF (v_old -> k) IS DISTINCT FROM (v_new -> k) THEN
        v_d_old := v_d_old || jsonb_build_object(k, v_old -> k);
        v_d_new := v_d_new || jsonb_build_object(k, v_new -> k);
      END IF;
    END LOOP;
    IF v_d_new = '{}'::jsonb THEN
      RETURN NULL;
    END IF;
    v_old := v_d_old;
    v_new := v_d_new;
  END IF;

  v_lic := CASE TG_TABLE_NAME
    WHEN 'licitacoes' THEN (v_full ->> 'id')::uuid
    WHEN 'composicoes_extraidas' THEN (v_full ->> 'licitacao_id')::uuid
    WHEN 'extracoes_ocr' THEN (v_full ->> 'licitacao_id')::uuid
    WHEN 'composicao_propria_itens' THEN (
      SELECT c.licitacao_id FROM composicoes_extraidas c
      WHERE c.id = (v_full ->> 'composicao_extraida_id')::uuid)
    ELSE NULL
  END;

  INSERT INTO orcamento_eventos
    (licitacao_id, usuario_id, papel_db, acao, tabela, registro_id, valor_anterior, valor_novo, trace_id)
  VALUES
    (v_lic, pavcon_ator(),
     coalesce(current_setting('request.jwt.claims', true)::json->>'role', current_user),
     TG_OP, TG_TABLE_NAME, v_full ->> 'id', v_old, v_new, pavcon_trace());
  RETURN NULL;
END;
$$;

DROP TRIGGER IF EXISTS trg_evento_licitacoes ON public.licitacoes;
CREATE TRIGGER trg_evento_licitacoes
  AFTER INSERT OR UPDATE OR DELETE ON public.licitacoes
  FOR EACH ROW EXECUTE FUNCTION public.trg_registrar_evento('updated_at,operacao_em_andamento,operacao_iniciada_em');

DROP TRIGGER IF EXISTS trg_evento_composicoes ON public.composicoes_extraidas;
CREATE TRIGGER trg_evento_composicoes
  AFTER INSERT OR UPDATE OR DELETE ON public.composicoes_extraidas
  FOR EACH ROW EXECUTE FUNCTION public.trg_registrar_evento('');

DROP TRIGGER IF EXISTS trg_evento_propria_itens ON public.composicao_propria_itens;
CREATE TRIGGER trg_evento_propria_itens
  AFTER INSERT OR UPDATE OR DELETE ON public.composicao_propria_itens
  FOR EACH ROW EXECUTE FUNCTION public.trg_registrar_evento('');

-- extracoes_ocr: o JSON inteiro é grande; registra só status/revisão
DROP TRIGGER IF EXISTS trg_evento_extracoes ON public.extracoes_ocr;
CREATE TRIGGER trg_evento_extracoes
  AFTER UPDATE OR DELETE ON public.extracoes_ocr
  FOR EACH ROW EXECUTE FUNCTION public.trg_registrar_evento('json_extraido,json_corrigido,conferencia_resultado');

DROP TRIGGER IF EXISTS trg_evento_code_mappings ON public.orcafascio_code_mappings;
CREATE TRIGGER trg_evento_code_mappings
  AFTER INSERT OR UPDATE OR DELETE ON public.orcafascio_code_mappings
  FOR EACH ROW EXECUTE FUNCTION public.trg_registrar_evento('atualizado_em');

-- Evento de negócio explícito (proposta, aprovação, override, ajuste de total)
CREATE OR REPLACE FUNCTION public.registrar_evento_orcamento(
  p_licitacao_id UUID,
  p_acao TEXT,
  p_usuario_id UUID,
  p_valor_anterior JSONB DEFAULT NULL,
  p_valor_novo JSONB DEFAULT NULL,
  p_motivo TEXT DEFAULT NULL,
  p_trace_id TEXT DEFAULT NULL
) RETURNS BIGINT
LANGUAGE sql SECURITY DEFINER SET search_path = public
AS $$
  INSERT INTO orcamento_eventos
    (licitacao_id, usuario_id, papel_db, acao, tabela, valor_anterior, valor_novo, motivo, trace_id)
  VALUES (p_licitacao_id, p_usuario_id, 'servidor', p_acao, NULL, p_valor_anterior, p_valor_novo,
          left(p_motivo, 2000), left(p_trace_id, 64))
  RETURNING id;
$$;
REVOKE ALL ON FUNCTION public.registrar_evento_orcamento(UUID, TEXT, UUID, JSONB, JSONB, TEXT, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.registrar_evento_orcamento(UUID, TEXT, UUID, JSONB, JSONB, TEXT, TEXT) TO service_role;

-- audit_log_integracoes: não perde o vínculo quando a licitação some e não
-- aceita alteração/remoção.
ALTER TABLE public.audit_log_integracoes
  DROP CONSTRAINT IF EXISTS audit_log_integracoes_licitacao_id_fkey;
DROP TRIGGER IF EXISTS trg_audit_integracoes_imutavel ON public.audit_log_integracoes;
CREATE TRIGGER trg_audit_integracoes_imutavel
  BEFORE UPDATE OR DELETE ON public.audit_log_integracoes
  FOR EACH ROW EXECUTE FUNCTION public.bloquear_alteracao_imutavel();

-- Licitação com revisão aprovada não pode ser apagada (só arquivada)
CREATE OR REPLACE FUNCTION public.impedir_exclusao_licitacao_aprovada()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF OLD.status = 'finalizado' OR OLD.aprovado_em IS NOT NULL
     OR EXISTS (SELECT 1 FROM orcamento_revisoes r WHERE r.licitacao_id = OLD.id) THEN
    RAISE EXCEPTION 'Licitação com proposta aprovada não pode ser excluída. Arquive-a.'
      USING ERRCODE = '42501';
  END IF;
  RETURN OLD;
END;
$$;

-- -----------------------------------------------------------------------------
-- F7. Revisões aprovadas (snapshot imutável) + tentativas de proposta
-- -----------------------------------------------------------------------------
CREATE TABLE IF NOT EXISTS public.orcamento_revisoes (
  id                            UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  licitacao_id                  UUID NOT NULL,
  numero                        INT NOT NULL,
  status                        TEXT NOT NULL DEFAULT 'aprovada'
                                CHECK (status IN ('aprovada', 'substituida')),
  snapshot                      JSONB NOT NULL,    -- cabeçalho + itens + subitens
  hash_sha256                   TEXT NOT NULL,
  total_edital                  NUMERIC(14, 2),
  valor_proposta                NUMERIC(14, 2),
  desconto_percentual           NUMERIC(7, 4),
  orcafascio_orcamento_base_id  TEXT,
  orcafascio_proposta_budget_id TEXT,
  proposta_gerada_por           UUID,
  aprovada_por                  UUID NOT NULL,
  aprovada_em                   TIMESTAMPTZ NOT NULL DEFAULT now(),
  motivo                        TEXT,
  substituida_em                TIMESTAMPTZ,
  UNIQUE (licitacao_id, numero)
);
ALTER TABLE public.orcamento_revisoes ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS orcamento_revisoes_leitura ON public.orcamento_revisoes;
CREATE POLICY orcamento_revisoes_leitura ON public.orcamento_revisoes
  FOR SELECT TO authenticated USING (is_active_user());
REVOKE DELETE, TRUNCATE ON public.orcamento_revisoes FROM PUBLIC, anon, authenticated, service_role;

-- Única alteração permitida: aprovada -> substituida
CREATE OR REPLACE FUNCTION public.revisao_so_substitui()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
BEGIN
  IF TG_OP = 'DELETE' THEN
    RAISE EXCEPTION 'Revisão aprovada não pode ser apagada.' USING ERRCODE = '42501';
  END IF;
  IF NEW.snapshot IS DISTINCT FROM OLD.snapshot
     OR NEW.hash_sha256 IS DISTINCT FROM OLD.hash_sha256
     OR NEW.valor_proposta IS DISTINCT FROM OLD.valor_proposta
     OR NEW.total_edital IS DISTINCT FROM OLD.total_edital
     OR NEW.aprovada_por IS DISTINCT FROM OLD.aprovada_por
     OR NEW.numero IS DISTINCT FROM OLD.numero
     OR NOT (OLD.status = 'aprovada' AND NEW.status = 'substituida') THEN
    RAISE EXCEPTION 'Revisão aprovada é imutável (só pode ser marcada como substituída).'
      USING ERRCODE = '42501';
  END IF;
  RETURN NEW;
END;
$$;
DROP TRIGGER IF EXISTS trg_revisao_imutavel ON public.orcamento_revisoes;
CREATE TRIGGER trg_revisao_imutavel
  BEFORE UPDATE OR DELETE ON public.orcamento_revisoes
  FOR EACH ROW EXECUTE FUNCTION public.revisao_so_substitui();

DROP TRIGGER IF EXISTS trg_impedir_exclusao_licitacao_aprovada ON public.licitacoes;
CREATE TRIGGER trg_impedir_exclusao_licitacao_aprovada
  BEFORE DELETE ON public.licitacoes
  FOR EACH ROW EXECUTE FUNCTION public.impedir_exclusao_licitacao_aprovada();

CREATE TABLE IF NOT EXISTS public.orcamento_propostas (
  id                   UUID PRIMARY KEY DEFAULT gen_random_uuid(),
  licitacao_id         UUID NOT NULL,
  revisao_numero       INT NOT NULL,
  budget_id_origem     TEXT,
  budget_id            TEXT,
  desconto_percentual  NUMERIC(7, 4) NOT NULL,
  total_edital         NUMERIC(14, 2),
  valor_calculado      NUMERIC(14, 2) NOT NULL,
  valor_aplicado       NUMERIC(14, 2),
  metodo               TEXT NOT NULL CHECK (metodo IN ('calculado', 'override')),
  motivo_override      TEXT,
  aceitou_mo_estimada  BOOLEAN NOT NULL DEFAULT false,
  status               TEXT NOT NULL DEFAULT 'iniciada'
                       CHECK (status IN ('iniciada', 'criada', 'verificada', 'falhou')),
  detalhe              JSONB NOT NULL DEFAULT '{}'::jsonb,
  criado_por           UUID NOT NULL,
  criado_em            TIMESTAMPTZ NOT NULL DEFAULT now(),
  atualizado_em        TIMESTAMPTZ NOT NULL DEFAULT now()
);
CREATE INDEX IF NOT EXISTS idx_orcamento_propostas_lic
  ON public.orcamento_propostas (licitacao_id, criado_em DESC);
ALTER TABLE public.orcamento_propostas ENABLE ROW LEVEL SECURITY;
DROP POLICY IF EXISTS orcamento_propostas_leitura ON public.orcamento_propostas;
CREATE POLICY orcamento_propostas_leitura ON public.orcamento_propostas
  FOR SELECT TO authenticated USING (is_active_user());
REVOKE DELETE, TRUNCATE ON public.orcamento_propostas FROM PUBLIC, anon, authenticated, service_role;

-- Itens travados enquanto a proposta está aprovada
CREATE OR REPLACE FUNCTION public.travar_itens_aprovados()
RETURNS TRIGGER LANGUAGE plpgsql AS $$
DECLARE
  v_lic UUID;
  v_status licitacao_status;
BEGIN
  IF TG_TABLE_NAME = 'composicao_propria_itens' THEN
    SELECT c.licitacao_id INTO v_lic FROM composicoes_extraidas c
    WHERE c.id = coalesce(NEW.composicao_extraida_id, OLD.composicao_extraida_id);
  ELSE
    v_lic := coalesce(NEW.licitacao_id, OLD.licitacao_id);
  END IF;
  SELECT status INTO v_status FROM licitacoes WHERE id = v_lic;
  IF v_status = 'finalizado' THEN
    RAISE EXCEPTION 'Orçamento aprovado está travado. Abra uma nova revisão para alterar itens.'
      USING ERRCODE = '42501';
  END IF;
  RETURN coalesce(NEW, OLD);
END;
$$;
DROP TRIGGER IF EXISTS trg_travar_composicoes ON public.composicoes_extraidas;
CREATE TRIGGER trg_travar_composicoes
  BEFORE INSERT OR UPDATE OR DELETE ON public.composicoes_extraidas
  FOR EACH ROW EXECUTE FUNCTION public.travar_itens_aprovados();
DROP TRIGGER IF EXISTS trg_travar_propria_itens ON public.composicao_propria_itens;
CREATE TRIGGER trg_travar_propria_itens
  BEFORE INSERT OR UPDATE OR DELETE ON public.composicao_propria_itens
  FOR EACH ROW EXECUTE FUNCTION public.travar_itens_aprovados();

-- Aprovação: grava snapshot imutável e trava a licitação
CREATE OR REPLACE FUNCTION public.aprovar_proposta(
  p_licitacao_id UUID,
  p_aprovador UUID,
  p_motivo TEXT DEFAULT NULL
) RETURNS UUID
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_lic licitacoes%ROWTYPE;
  v_prop orcamento_propostas%ROWTYPE;
  v_snapshot JSONB;
  v_rev_id UUID;
  v_role user_role;
BEGIN
  SELECT * INTO v_lic FROM licitacoes WHERE id = p_licitacao_id FOR UPDATE;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Licitação não encontrada.';
  END IF;
  IF v_lic.status <> 'fase1_concluida' THEN
    RAISE EXCEPTION 'Só é possível aprovar com o orçamento base concluído (status atual: %).', v_lic.status;
  END IF;
  SELECT role INTO v_role FROM profiles WHERE id = p_aprovador AND ativo;
  IF v_role IS NULL OR v_role::text NOT IN ('admin', 'aprovador') THEN
    RAISE EXCEPTION 'Usuário sem permissão de aprovação.' USING ERRCODE = '42501';
  END IF;
  SELECT * INTO v_prop FROM orcamento_propostas
   WHERE licitacao_id = p_licitacao_id AND status = 'verificada'
     AND budget_id = v_lic.orcafascio_proposta_budget_id
   ORDER BY criado_em DESC LIMIT 1;
  IF NOT FOUND THEN
    RAISE EXCEPTION 'Não há proposta verificada no Orçafascio para aprovar. Gere a proposta novamente.';
  END IF;
  IF v_prop.criado_por = p_aprovador THEN
    RAISE EXCEPTION 'Quem gerou a proposta não pode aprová-la (segregação de funções).'
      USING ERRCODE = '42501';
  END IF;
  IF v_prop.total_edital IS NOT NULL AND v_prop.valor_aplicado > v_prop.total_edital THEN
    RAISE EXCEPTION 'Valor da proposta (%) acima do total do edital (%).', v_prop.valor_aplicado, v_prop.total_edital;
  END IF;

  SELECT jsonb_build_object(
    'cabecalho', jsonb_build_object(
      'bdi_referencia_edital', v_lic.bdi_referencia_edital,
      'leis_sociais_referencia', v_lic.leis_sociais_referencia,
      'data_base_descricao', v_lic.data_base_descricao,
      'com_desoneracao', v_lic.com_desoneracao),
    'itens', coalesce(jsonb_agg(
      to_jsonb(c) - 'licitacao_id' || jsonb_build_object('subitens', coalesce((
        SELECT jsonb_agg(to_jsonb(s) - 'composicao_extraida_id' ORDER BY s.ordem)
        FROM composicao_propria_itens s WHERE s.composicao_extraida_id = c.id), '[]'::jsonb))
      ORDER BY c.ordem), '[]'::jsonb))
  INTO v_snapshot
  FROM composicoes_extraidas c WHERE c.licitacao_id = p_licitacao_id;

  INSERT INTO orcamento_revisoes (
    licitacao_id, numero, snapshot, hash_sha256, total_edital, valor_proposta,
    desconto_percentual, orcafascio_orcamento_base_id, orcafascio_proposta_budget_id,
    proposta_gerada_por, aprovada_por, motivo)
  VALUES (
    p_licitacao_id, v_lic.revisao_numero, v_snapshot,
    encode(sha256(convert_to(v_snapshot::text, 'UTF8')), 'hex'),
    v_prop.total_edital, v_prop.valor_aplicado, v_prop.desconto_percentual,
    v_lic.orcafascio_orcamento_base_id, v_lic.orcafascio_proposta_budget_id,
    v_prop.criado_por, p_aprovador, left(p_motivo, 2000))
  RETURNING id INTO v_rev_id;

  UPDATE licitacoes SET status = 'definindo_estrategia' WHERE id = p_licitacao_id;
  UPDATE licitacoes SET status = 'gerando_proposta' WHERE id = p_licitacao_id;
  UPDATE licitacoes
     SET status = 'finalizado', aprovado_por = p_aprovador, aprovado_em = now(),
         valor_proposta_pavcon = v_prop.valor_aplicado,
         desconto_percentual = v_prop.desconto_percentual
   WHERE id = p_licitacao_id;

  PERFORM registrar_evento_orcamento(p_licitacao_id, 'aprovar_proposta', p_aprovador, NULL,
    jsonb_build_object('revisao', v_lic.revisao_numero, 'valor', v_prop.valor_aplicado,
                       'desconto', v_prop.desconto_percentual, 'revisao_id', v_rev_id), p_motivo);
  RETURN v_rev_id;
END;
$$;
REVOKE ALL ON FUNCTION public.aprovar_proposta(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.aprovar_proposta(UUID, UUID, TEXT) TO service_role;

-- Nova revisão depois da aprovação: a aprovada vira 'substituida' (continua
-- guardada) e a licitação volta para revisão com o número incrementado.
CREATE OR REPLACE FUNCTION public.abrir_nova_revisao(
  p_licitacao_id UUID,
  p_usuario UUID,
  p_motivo TEXT
) RETURNS INT
LANGUAGE plpgsql SECURITY DEFINER SET search_path = public
AS $$
DECLARE
  v_lic licitacoes%ROWTYPE;
BEGIN
  IF coalesce(trim(p_motivo), '') = '' THEN
    RAISE EXCEPTION 'Informe o motivo da nova revisão.';
  END IF;
  SELECT * INTO v_lic FROM licitacoes WHERE id = p_licitacao_id FOR UPDATE;
  IF v_lic.status <> 'finalizado' THEN
    RAISE EXCEPTION 'Nova revisão só é necessária para proposta aprovada (status atual: %).', v_lic.status;
  END IF;
  UPDATE orcamento_revisoes SET status = 'substituida', substituida_em = now()
   WHERE licitacao_id = p_licitacao_id AND status = 'aprovada';

  PERFORM set_config('pavcon.nova_revisao', 'on', true);
  UPDATE licitacoes
     SET status = 'aguardando_revisao_humana',
         revisao_numero = v_lic.revisao_numero + 1,
         aprovado_por = NULL, aprovado_em = NULL, finalizada_em = NULL,
         fase1_concluida_em = NULL,
         orcafascio_orcamento_base_id = NULL, orcafascio_orcamento_base_codigo = NULL,
         orcafascio_proposta_budget_id = NULL, cadastro_resumo = NULL
   WHERE id = p_licitacao_id;
  PERFORM set_config('pavcon.nova_revisao', 'off', true);

  UPDATE composicoes_extraidas SET orcafascio_composition_id = NULL
   WHERE licitacao_id = p_licitacao_id;

  PERFORM registrar_evento_orcamento(p_licitacao_id, 'abrir_nova_revisao', p_usuario,
    jsonb_build_object('revisao', v_lic.revisao_numero),
    jsonb_build_object('revisao', v_lic.revisao_numero + 1), p_motivo);
  RETURN v_lic.revisao_numero + 1;
END;
$$;
REVOKE ALL ON FUNCTION public.abrir_nova_revisao(UUID, UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.abrir_nova_revisao(UUID, UUID, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- F4/F5. Gravação atômica dos itens (substitui TODOS os itens da licitação)
-- -----------------------------------------------------------------------------
-- p_itens: [{item_codigo, item_nivel, item_pai_codigo, tipo_linha, codigo, fonte,
--            descricao, unidade, quantidade, preco_unitario_sem_bdi,
--            preco_unitario_com_bdi, preco_total, metadata,
--            subitens: [{classe, codigo, fonte, descricao, unidade, coeficiente,
--                        preco_unitario}]}]
CREATE OR REPLACE FUNCTION public.gravar_itens_orcamento(
  p_licitacao_id UUID,
  p_extracao_id UUID,
  p_itens JSONB
) RETURNS JSONB
LANGUAGE plpgsql
SET search_path = public
AS $$
DECLARE
  v_item JSONB;
  v_sub JSONB;
  v_idx INT := 0;
  v_sidx INT;
  v_comp_id UUID;
  v_n_sub INT := 0;
BEGIN
  IF jsonb_typeof(p_itens) <> 'array' THEN
    RAISE EXCEPTION 'p_itens deve ser um array';
  END IF;

  -- Remove TODOS os itens da licitação (inclusive de extrações antigas).
  DELETE FROM composicoes_extraidas WHERE licitacao_id = p_licitacao_id;

  FOR v_item IN SELECT * FROM jsonb_array_elements(p_itens) LOOP
    INSERT INTO composicoes_extraidas (
      licitacao_id, extracao_id, item_codigo, item_nivel, item_pai_codigo, tipo_linha,
      codigo, fonte, descricao, unidade, quantidade, preco_unitario_sem_bdi,
      preco_unitario_com_bdi, preco_total, ordem, metadata)
    VALUES (
      p_licitacao_id, p_extracao_id,
      v_item ->> 'item_codigo',
      (v_item ->> 'item_nivel')::int,
      nullif(v_item ->> 'item_pai_codigo', ''),
      v_item ->> 'tipo_linha',
      nullif(v_item ->> 'codigo', ''),
      nullif(v_item ->> 'fonte', '')::fonte_referencia,
      v_item ->> 'descricao',
      nullif(v_item ->> 'unidade', ''),
      (v_item ->> 'quantidade')::numeric,
      (v_item ->> 'preco_unitario_sem_bdi')::numeric,
      (v_item ->> 'preco_unitario_com_bdi')::numeric,
      (v_item ->> 'preco_total')::numeric,
      v_idx,
      coalesce(v_item -> 'metadata', '{}'::jsonb))
    RETURNING id INTO v_comp_id;

    v_sidx := 0;
    FOR v_sub IN SELECT * FROM jsonb_array_elements(coalesce(v_item -> 'subitens', '[]'::jsonb)) LOOP
      INSERT INTO composicao_propria_itens (
        composicao_extraida_id, classe, codigo, fonte, descricao, unidade,
        coeficiente, preco_unitario, preco_total, ordem)
      VALUES (
        v_comp_id,
        (v_sub ->> 'classe')::classe_item_composicao,
        nullif(v_sub ->> 'codigo', ''),
        (v_sub ->> 'fonte')::fonte_referencia,
        v_sub ->> 'descricao',
        nullif(v_sub ->> 'unidade', ''),
        (v_sub ->> 'coeficiente')::numeric,
        (v_sub ->> 'preco_unitario')::numeric,
        CASE WHEN v_sub ->> 'preco_unitario' IS NULL THEN NULL
             ELSE round((v_sub ->> 'coeficiente')::numeric * (v_sub ->> 'preco_unitario')::numeric, 4) END,
        v_sidx);
      v_sidx := v_sidx + 1;
      v_n_sub := v_n_sub + 1;
    END LOOP;
    v_idx := v_idx + 1;
  END LOOP;

  RETURN jsonb_build_object('itens', v_idx, 'subitens', v_n_sub);
END;
$$;
REVOKE ALL ON FUNCTION public.gravar_itens_orcamento(UUID, UUID, JSONB) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.gravar_itens_orcamento(UUID, UUID, JSONB) TO service_role;

-- -----------------------------------------------------------------------------
-- S15. Uma operação pesada por vez em cada licitação
-- -----------------------------------------------------------------------------
CREATE OR REPLACE FUNCTION public.adquirir_operacao(
  p_licitacao_id UUID,
  p_operacao TEXT,
  p_ttl_minutos INT DEFAULT 15
) RETURNS BOOLEAN
LANGUAGE plpgsql SET search_path = public
AS $$
DECLARE
  v_ok BOOLEAN;
BEGIN
  UPDATE licitacoes
     SET operacao_em_andamento = p_operacao, operacao_iniciada_em = now()
   WHERE id = p_licitacao_id
     AND (operacao_em_andamento IS NULL
          OR operacao_iniciada_em < now() - make_interval(mins => p_ttl_minutos))
  RETURNING true INTO v_ok;
  RETURN coalesce(v_ok, false);
END;
$$;
CREATE OR REPLACE FUNCTION public.liberar_operacao(p_licitacao_id UUID, p_operacao TEXT)
RETURNS VOID LANGUAGE sql SET search_path = public AS $$
  UPDATE licitacoes SET operacao_em_andamento = NULL, operacao_iniciada_em = NULL
   WHERE id = p_licitacao_id AND operacao_em_andamento = p_operacao;
$$;
REVOKE ALL ON FUNCTION public.adquirir_operacao(UUID, TEXT, INT) FROM PUBLIC, anon, authenticated;
REVOKE ALL ON FUNCTION public.liberar_operacao(UUID, TEXT) FROM PUBLIC, anon, authenticated;
GRANT EXECUTE ON FUNCTION public.adquirir_operacao(UUID, TEXT, INT) TO service_role;
GRANT EXECUTE ON FUNCTION public.liberar_operacao(UUID, TEXT) TO service_role;

-- -----------------------------------------------------------------------------
-- S7. Mapeamentos de código: só os aprovados por um humano valem
-- -----------------------------------------------------------------------------
ALTER TABLE public.orcafascio_code_mappings
  ADD COLUMN IF NOT EXISTS status TEXT NOT NULL DEFAULT 'pendente',
  ADD COLUMN IF NOT EXISTS origem TEXT,
  ADD COLUMN IF NOT EXISTS aprovado_por UUID,
  ADD COLUMN IF NOT EXISTS aprovado_em TIMESTAMPTZ;
ALTER TABLE public.orcafascio_code_mappings
  DROP CONSTRAINT IF EXISTS ck_code_mappings_status,
  ADD CONSTRAINT ck_code_mappings_status CHECK (status IN ('pendente', 'aprovado', 'rejeitado'));

-- Legado: substituições escritas por humano ficam aprovadas; as sugeridas
-- por IA voltam para revisão; as sem substituto continuam pendentes.
UPDATE public.orcafascio_code_mappings
   SET origem = CASE
         WHEN motivo ILIKE 'OrçaPav AI%' OR motivo ILIKE 'OrçaPav Worker%' OR motivo ILIKE 'Cláudio:%' THEN 'ia'
         WHEN motivo ILIKE 'addItemsToComposition%' THEN 'auto_falha'
         ELSE 'manual' END
 WHERE origem IS NULL;
UPDATE public.orcafascio_code_mappings
   SET status = 'aprovado', aprovado_em = now()
 WHERE origem = 'manual' AND codigo_substituto IS NOT NULL AND status = 'pendente';

ALTER TABLE public.orcapav_knowledge_codes
  ADD COLUMN IF NOT EXISTS validado BOOLEAN NOT NULL DEFAULT false;
UPDATE public.orcapav_knowledge_codes SET validado = true
 WHERE fonte_descoberta = 'manual' AND validado = false;
