-- Funções antigas ainda publicadas gravavam os 4 últimos caracteres da senha
-- do Orçafascio em audit_log_integracoes.request_payload.password. Em vez de
-- depender de cada função ser republicada, o banco passa a descartar os
-- campos de senha antes de gravar, para qualquer chamador.

CREATE OR REPLACE FUNCTION public.audit_log_remover_senha()
RETURNS trigger
LANGUAGE plpgsql SET search_path = public
AS $$
BEGIN
  IF NEW.request_payload IS NOT NULL AND jsonb_typeof(NEW.request_payload) = 'object' THEN
    NEW.request_payload := NEW.request_payload - 'password' - 'senha' - 'pass';
  END IF;
  IF NEW.response_payload IS NOT NULL AND jsonb_typeof(NEW.response_payload) = 'object' THEN
    NEW.response_payload := NEW.response_payload - 'password' - 'senha' - 'pass';
  END IF;
  RETURN NEW;
END;
$$;

DROP TRIGGER IF EXISTS trg_audit_log_remover_senha ON public.audit_log_integracoes;
CREATE TRIGGER trg_audit_log_remover_senha
  BEFORE INSERT ON public.audit_log_integracoes
  FOR EACH ROW EXECUTE FUNCTION public.audit_log_remover_senha();

-- Limpa os registros gravados depois da primeira redação.
ALTER TABLE public.audit_log_integracoes DISABLE TRIGGER trg_audit_integracoes_imutavel;
UPDATE public.audit_log_integracoes
   SET request_payload = request_payload - 'password' - 'senha' - 'pass'
 WHERE request_payload ?| array['password', 'senha', 'pass'];
ALTER TABLE public.audit_log_integracoes ENABLE TRIGGER trg_audit_integracoes_imutavel;
