-- Seeds de mão de obra SINAPI 882xx/883xx não conferidos com a tabela oficial
-- (88323 aparece como origem e destino; padrão aritmético +64). Ficam como não
-- validados até conferência humana; o pipeline só deve usar validado = true.
UPDATE public.orcapav_knowledge_codes
   SET validado = false,
       motivo = left(coalesce(motivo, '') || ' | [auditoria 21/12/2026] não validado: padrão aritmético +64 sem conferência com a tabela SINAPI oficial; 88323 aparece como origem e destino.', 500)
 WHERE fonte_original = 'SINAPI' AND codigo_original ~ '^882[0-9]{2}$|^883[0-9]{2}$';
