-- O sanitizador antigo guardava os 4 últimos caracteres da senha do Orçafascio
-- em request_payload.password. Remove o campo dos registros antigos. A tabela é
-- imutável; o trigger é desligado só dentro desta transação.
ALTER TABLE public.audit_log_integracoes DISABLE TRIGGER trg_audit_integracoes_imutavel;
UPDATE public.audit_log_integracoes
   SET request_payload = request_payload - 'password'
 WHERE request_payload ? 'password';
ALTER TABLE public.audit_log_integracoes ENABLE TRIGGER trg_audit_integracoes_imutavel;
