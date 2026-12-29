-- =============================================================================
-- scripts/diagnostico-sem-fonte.sql
--
-- A soma dos servicos extraidos passou do valor do edital? Esta consulta mostra
-- de onde vem a diferenca, ANTES de cadastrar no Orcafascio.
--
-- Como usar: troque o trecho do titulo na linha "alvo" abaixo, cole tudo no
-- SQL Editor do Supabase (projeto cwgjjjlyccgivscngzgz) e rode. So le.
--
-- Devolve UMA linha com um JSON:
--   licitacao   - titulo, valor do edital e soma dos servicos extraidos
--   por_fonte   - soma por tabela de preco (SINAPI, SICRO, PROPRIA, sem fonte...)
--   sem_fonte   - cada servico sem fonte ou sem codigo, com a marca
--                 "igual_a_subtotal" quando o valor dele e igual ao subtotal de
--                 um grupo ou de outro servico da mesma planilha: sinal de linha
--                 de resumo/cronograma lida como servico, que NAO e item novo.
-- =============================================================================
with alvo as (
  select l.id, l.titulo, l.valor_total_edital
  from licitacoes l
  where l.titulo ilike '%' || 'MARAB' || '%'
  order by l.created_at desc
  limit 1
),
linhas as (
  select c.*
  from composicoes_extraidas c
  where c.licitacao_id = (select id from alvo)
),
servicos as (
  select * from linhas where tipo_linha = 'servico'
),
sem_fonte as (
  select s.ordem, s.item_codigo, left(s.descricao, 70) as descricao,
         s.quantidade, s.preco_total,
         exists (
           select 1 from linhas o
           where o.id <> s.id
             and o.preco_total is not null and s.preco_total is not null
             and abs(o.preco_total - s.preco_total) <= 0.05
             and (o.tipo_linha = 'grupo' or coalesce(btrim(o.fonte), '') <> '')
         ) as igual_a_subtotal
  from servicos s
  where coalesce(btrim(s.fonte), '') = '' or coalesce(btrim(s.codigo), '') = ''
  order by s.ordem
)
select jsonb_pretty(jsonb_build_object(
  'licitacao', (
    select jsonb_build_object(
      'id', a.id,
      'titulo', left(a.titulo, 90),
      'valor_edital', a.valor_total_edital,
      'soma_servicos', (select round(sum(coalesce(preco_total, 0)), 2) from servicos),
      'qtd_servicos', (select count(*) from servicos)
    ) from alvo a
  ),
  'por_fonte', (
    select jsonb_object_agg(f, jsonb_build_object('qtd', n, 'soma', soma))
    from (
      select coalesce(nullif(btrim(fonte), ''), '(sem fonte)') as f,
             count(*) as n, round(sum(coalesce(preco_total, 0)), 2) as soma
      from servicos group by 1
    ) x
  ),
  'sem_fonte', (
    select jsonb_build_object(
      'qtd', count(*),
      'soma', round(sum(coalesce(preco_total, 0)), 2),
      'qtd_igual_a_subtotal', count(*) filter (where igual_a_subtotal),
      'soma_igual_a_subtotal', round(sum(coalesce(preco_total, 0)) filter (where igual_a_subtotal), 2),
      -- so as 60 primeiras, para caber na tela do SQL Editor
      'linhas', (select jsonb_agg(to_jsonb(p) order by p.ordem)
                 from (select * from sem_fonte order by ordem limit 60) p)
    ) from sem_fonte sf
  )
)) as diagnostico;
