# Auditoria técnica — Módulo de Orçamento (OrçaPav / pavcon-licitacoes)

Data: 21/12/2026 · Escopo: cadastro (extração → revisão), cálculo (proposta readequada), revisão e "aprovação" do orçamento.
Método: leitura do código do repositório + conferência **somente leitura** no projeto Supabase de produção
`LICITAÇÃO - PLATAFORMA ACERTA` (permissões de funções/views, Edge Functions publicadas, `audit_log_integracoes`, logs das funções).
Nada foi alterado em produção.

> Design System Pavcon: não foi fornecido (Figma/PDF/guidelines). Esta auditoria cobre segurança, integridade e
> acertividade do cadastro. A parte de tokens de design/componentes fica pendente até receber a documentação.

---

## 0. Como o sistema funciona hoje (o que foi auditado)

| Camada | Tecnologia |
|---|---|
| Frontend | Next.js 16 (App Router, Server Actions) na Vercel — `frontend/` |
| Backend | Supabase: Postgres + RLS, Auth (email/senha), Storage, Edge Functions Deno — `supabase/` |
| Integração | Orçafascio via **sessão web (cookie + CSRF)** e API pública; automação de navegador via `claudio-proxy/` |
| IA | Gemini (extração do PDF), Claude/Gemini (agentes de correção de códigos) |

Fluxo real do orçamento:

1. **Cadastro (extração)**: PDF → `extracao-edital` (Gemini) ou JSON manual (`importarExtracaoManual`) → `composicoes_extraidas` + `composicao_propria_itens`.
2. **Revisão**: `extraction-editor.tsx` → `saveExtractionEdits` regrava os itens; `approveExtraction` muda status.
3. **Orçamento base**: `orcafascio-cadastrar-edital` (MyBase, composições próprias) + `orcafascio-cadastrar-orcamento` (cria o orçamento, bases, BDI, encargos, itens).
4. **Cálculo da proposta**: `calcularProposta` (desconto que "não incide sobre mão de obra").
5. **Proposta readequada**: `orcafascio-cadastrar-proposta` = copiar orçamento base + "Ajustar valor" linear.

**Não existe etapa de aprovação.** Não há papel de aprovador, campo `aprovado_por/aprovado_em`, bloqueio pós-aprovação
nem versão. Em produção **todos os perfis são `admin`** (consulta em `profiles`), então a separação cadastra/revisa/aprova não existe na prática.

---

## 1. Diagnóstico do erro 404 na Proposta Readequada (prioridade do usuário)

### O que os registros de produção mostram (21/12/2026, UTC)

| Hora | Evento | Resultado |
|---|---|---|
| 13:47:05–07 | Orçamento base criado (`createBudget` → `update_bases` → `update_bdi` → `update_leis_sociais` → `items`) | OK |
| 13:51:05 | Proposta #1: `POST /orc/orcamentos/copiar?id=<base>` | 302 → novo orçamento |
| 13:51:21 | Proposta #1: `POST /v2023/orc/orcamentos/<novo>/ajustar_valor_passo_2` | **200 com página HTML** (nas propostas que funcionaram em julho a resposta era **302**) |
| 13:51:29 | Edge Function `orcafascio-cadastrar-proposta` responde ao frontend | **200** |
| 13:52:00 | Proposta #2 (com "pular ajuste"): `copiar` | 302 → outro orçamento novo |
| 13:52:25 | Edge Function responde | **200** (verificação só "passou" na 4ª tentativa, ~20 s) |

Depois disso, **a licitação foi apagada**. As linhas de auditoria perderam o vínculo (`licitacao_id` virou NULL por
`ON DELETE SET NULL`), e os IDs da proposta salvos na licitação sumiram com ela.

**Conclusão:** o 404 **não vem da nossa API**: a função devolveu 200 nas duas vezes. O 404 aparece quando o orçamentista
abre o link `https://app.orcafascio.com/orc/orcamentos/<id-da-cópia>` no Orçafascio. Nosso sistema reporta sucesso sobre
um orçamento que o Orçafascio não consegue abrir, por quatro falhas combinadas:

| # | Falha | Evidência | Efeito |
|---|---|---|---|
| P1 | **A verificação aceita redirecionamento como sucesso.** Qualquer 2xx **ou 3xx** de `/v2023/bud/budgets/{id}` conta como "verificada". Um orçamento inexistente responde 302 (para a listagem/login) e passa. | `orcafascio-cadastrar-proposta/index.ts:243` | Link quebrado entregue como "Proposta verificada". |
| P2 | **"Ajustar valor" que não foi aplicado conta como sucesso.** `postForm` trata qualquer 200 como OK, mas o passo 2 bem-sucedido responde 302. O 200 com HTML é o Orçafascio re-renderizando a tela (formulário/erro), ou seja, o ajuste **não** foi aplicado. | `_shared/orcafascio-web-v2023.ts:213-225`, `:535-542` | Proposta sai sem desconto ou em estado inconsistente, sem nenhum aviso. |
| P3 | **Cópia por rota antiga de um orçamento criado no modelo 2023.** O base é criado com `version_2023: true` e itens pela API `/v2023/bud/...`, mas a cópia usa a rota antiga `/orc/orcamentos/copiar` e o link entregue também é o da rota antiga. É a causa mais provável do 404 ao abrir: a cópia fica num estado que o Orçafascio não renderiza. | `orcafascio-cadastrar-orcamento/index.ts:385`; `_shared/orcafascio-web-v2023.ts:491` | 404/500 ao abrir a cópia. **A confirmar** com acesso ao Orçafascio (o host não é acessível deste ambiente de auditoria). |
| P4 | **O budget_id é salvo mesmo quando a verificação falha**, e a tela só mostra o link. Cada tentativa cria **mais uma cópia órfã** no Orçafascio (hoje foram 2 em 1 minuto). | `orcafascio-cadastrar-proposta/index.ts:276-289` | Orçamentos "fantasma" acumulam e o usuário não sabe qual é o válido. |

### Correção proposta (em ordem)

1. **Verificação estrita** (P1): considerar OK só `GET /orc/orcamentos/{id}` = **200** *e* conteúdo com o código/descrição do orçamento. 3xx = falha. Se falhar: `ok:false`, HTTP 502 e mensagem "O Orçafascio criou a cópia {id}, mas ela não abre. Ela **não** foi vinculada à licitação. Apague-a na lixeira do Orçafascio."
2. **Ajustar valor com confirmação** (P2): exigir 302 no `ajustar_valor_passo_2` e depois **ler o total do orçamento** e comparar com o alvo (tolerância de R$ 0,01). Divergência = erro explícito, nunca aviso silencioso.
3. **Cópia pela rota 2023** (P3): capturar no navegador (via `claudio-proxy`) a requisição que o botão "Copiar" da interface 2023 faz e usar a mesma rota/URL no `copyBudget` e no `budget_url`. Até isso, a alternativa segura é **não copiar**: criar a proposta como novo orçamento pelo mesmo caminho do base (`cadastrar-orcamento` com `proposta`), que é o fluxo verificado.
4. **Idempotência** (P4): antes de copiar, se já existe `orcafascio_proposta_budget_id` verificado para a mesma revisão, reaproveitar; gravar cada tentativa em tabela própria (`orcamento_propostas`, ver §4) com status `criada | verificada | falhou`.
5. **Não apagar a trilha** ao excluir licitação (ver S10).

---

## 2. Auditoria de segurança — falhas priorizadas

Legenda: **C** crítica · **A** alta · **M** média · **B** baixa. "Confirmado em produção" = verificado por consulta somente leitura.

| ID | Sev. | Falha | Evidência | Impacto | Correção concreta |
|---|---|---|---|---|---|
| S1 | **C** | **Token da API do Orçafascio lido com a chave pública.** `get_orcafascio_token` é `SECURITY DEFINER`, sem `REVOKE`: `anon` e `authenticated` têm EXECUTE (**confirmado em produção**). | `migrations/20260507000004_functions_triggers.sql:189` | Quem tiver a anon key (está no bundle do navegador) e um `credential_id` obtém o JWT do Orçafascio da empresa. | `REVOKE ALL ON FUNCTION get_orcafascio_token(uuid) FROM PUBLIC, anon, authenticated; GRANT EXECUTE … TO service_role;` + `SET search_path = public`. Fazer o mesmo em `destravar_extracoes_travadas` e `incrementar_reuso_composicao` (também executáveis por `anon`, **confirmado**). |
| S2 | **C** | **Dados de todas as licitações vazam pela view.** `vw_dashboard_licitacoes` sem `security_invoker`, com SELECT para `anon` (**confirmado**). A view roda como dona e ignora RLS. | `…functions_triggers.sql:210` | Qualquer pessoa com a anon key lê título, órgão, valor do edital, **BDI Pavcon, desconto e valor da proposta**: informação competitiva em licitação. | `ALTER VIEW vw_dashboard_licitacoes SET (security_invoker = true); REVOKE SELECT ON vw_dashboard_licitacoes FROM anon;` |
| S3 | **C** | **Edge Functions de diagnóstico publicadas e sem autenticação de usuário.** `orcafascio-test-add-resource` está com `verify_jwt=false` (**confirmado**: aberta à internet). `orcafascio-inspect-budget`, `orcafascio-test-budget-resource` e `orcapav-worker` não chamam `requireAuthenticatedUser` (basta a anon key). | `orcafascio-test-add-resource/index.ts:31-52`, `orcafascio-inspect-budget/index.ts:37-80`, `orcapav-worker/index.ts:357` | Uso da conta Orçafascio da empresa por terceiros. O `inspect-budget` aceita `extra_paths` livre e faz `fetch(\`${BASE}${path}\`)` **com o cookie de sessão**: um path `@host-externo/...` envia o cookie para outro domínio (SSRF/exfiltração). O worker gasta créditos do Gemini e grava mapeamentos globais. | **Despublicar já** `orcafascio-test-add-resource`, `orcafascio-test-budget-resource`, `orcafascio-inspect-budget`, `gemini-diag` e `claude-diag` (as duas últimas estão em produção e **nem existem no repositório**). No worker: exigir segredo de cron (`x-cron-secret`) ou usuário admin. |
| S4 | **C** | **Autorização só por "estar logado" em todas as ações que gravam no orçamento.** Server Actions usam `service_role` após checar apenas `auth.getUser()`: `saveExtractionEdits`, `importarExtracaoManual`, `calcularProposta`, `resetOrcafascio`, `resetToDraft`, `resetToReview`. As Edge Functions de cadastro, proposta e ajuste também não verificam papel, `ativo` nem dono. | `actions.ts:226-239, 589-632, 1176-1200, 1546-1685`; `_shared/supabase.ts:54-64` | Qualquer conta (inclusive `visualizador` ou desativada que ainda tenha sessão) altera preços e quantidades, apaga extrações ou zera o orçamento de **qualquer** licitação, em **qualquer** status (inclusive `finalizado`). | Criar `requireRole(licitacaoId, ['admin','orcamentista'])` no servidor: busca `profiles.ativo`/`role` e `licitacoes.criado_por`, e bloqueia por status (ver §3, F7). Chamar no início de **toda** action/função que grava. Na Edge Function, o mesmo em `_shared/supabase.ts` (`requireActiveUser(roles)`). |
| S5 | **A** | **Valor da proposta definido pelo cliente, sem limite.** `cadastrarPropostaOrcafascio(…, valorAlvoDireto)` e a Edge Function aceitam `valor_proposta` arbitrário, sem conferir com o desconto nem com o total do edital. `orcafascio-ajustar-total` aceita qualquer `valor_total_alvo`, em qualquer status, e não grava o valor anterior. | `actions.ts:1411-1412`; `orcafascio-cadastrar-proposta/index.ts:121`; `orcafascio-ajustar-total/index.ts:50-97` | É possível "burlar o total": proposta acima do valor do edital (desclassificação) ou valor sem relação com o desconto informado, gravado em `valor_proposta_pavcon`. | O servidor **recalcula** o valor a partir da revisão aprovada e ignora o valor do cliente. Override manual só com perfil aprovador, justificativa obrigatória, regra `valor ≤ total_edital` e registro em `orcamento_eventos` (§4). |
| S6 | **A** | **RLS de `licitacoes` sem `WITH CHECK` e máquina de estados com "porta dos fundos".** O criador pode alterar qualquer coluna (BDI, valores, IDs do Orçafascio, `criado_por`). O trigger aceita qualquer status a partir de `erro`, e ir para `erro` é sempre permitido: `finalizado → erro → rascunho`. | `rls_policies.sql:131`; `functions_triggers.sql:77-86` | Status e valores mudam sem trilha, contornando o fluxo; os resets usam exatamente esse atalho. | `WITH CHECK (criado_por = OLD.criado_por …)` via trigger que bloqueia colunas financeiras para `authenticated`. Na máquina de estados: guardar `status_anterior` ao entrar em `erro` e permitir sair **só** para ele; `finalizado`/aprovado só sai por nova revisão (§4). |
| S7 | **A** | **Agentes de IA gravam mapeamentos globais de código sem aprovação.** `claudio-chat` (tool `sugerir_mapeamento_code`), `orcapav-worker` e `orcapav-corrigir-gemini` fazem upsert em `orcafascio_code_mappings`/`orcapav_knowledge_codes` com `service_role`. Essa tabela é aplicada automaticamente pelo `cadastrar-edital` em **todos os editais futuros**. | `claudio-chat/index.ts:266-283`; `orcapav-worker/index.ts:176-199`; `orcafascio-cadastrar-edital/index.ts:617-628` | Uma sugestão errada do LLM (ou induzida por texto do PDF) troca composições e preços de todos os orçamentos seguintes, sem revisão humana. | Mapeamento sugerido entra como `status='pendente'` e só vale após aprovação de admin (`aprovado_por`, `aprovado_em`). O cadastro usa apenas os aprovados. |
| S8 | **A** | **Tabelas do agente graváveis por qualquer autenticado.** Políticas `FOR ALL … USING (true) WITH CHECK (true)` em `agente_diagnosticos` e `agente_padroes_aprendidos` ("padrões aplicados automaticamente em editais futuros"). | `migrations/20260602000001_agente_suporte.sql:62-68` | Envenenamento dos padrões de correção. | Trocar por `USING (is_admin())` para escrita; leitura para `is_active_user()`. |
| S9 | **A** | **Perfil desativado pode se reativar; admin decidido em dois lugares.** A política "Usuário edita próprio perfil" não impede alterar `ativo`. O admin do frontend vem de `ADMIN_EMAILS` (env) e o do banco de `profiles.role`: duas fontes de verdade. | `rls_policies.sql:51-54`; `frontend/src/lib/auth.ts:7-17` | Desligar um usuário não tem efeito garantido; as permissões divergem entre tela e banco. | `WITH CHECK (… AND ativo = (SELECT ativo FROM profiles WHERE id = auth.uid()))`. Usar **só** `profiles.role` (remover `ADMIN_EMAILS`). Ao desativar, chamar `auth.admin.signOut(userId)` / banir no Auth. |
| S10 | **A** | **A trilha de auditoria é apagável.** `audit_log_integracoes.licitacao_id … ON DELETE SET NULL`; `deleteLicitacao` apaga a licitação e o PDF; os resets apagam extrações sem registro. Não existe log de **quem alterou qual valor**. | `tables.sql:369`; `dashboard/actions.ts:8-29`; `actions.ts:1595-1630` | Foi exatamente o que aconteceu no 404 de hoje: impossível reconstruir. | Soft delete (`arquivada`) em vez de DELETE; tabela imutável `orcamento_eventos` (§4) com `licitacao_id` **sem FK** (ou `ON DELETE RESTRICT`), sem UPDATE/DELETE para ninguém (trigger que dá `RAISE` em UPDATE/DELETE). |
| S11 | **M** | **Redirecionamento aberto no login.** `next` vem do usuário: `redirect(next)` em `signIn` e `new URL(next, origin)` no callback (`//site-externo` sai do domínio). | `login/actions.ts:11,30`; `auth/callback/route.ts:7,13` | Phishing com link legítimo da Pavcon. | Aceitar só caminhos internos: `next.startsWith('/') && !next.startsWith('//')`; senão `/dashboard`. |
| S12 | **M** | **CORS `*`, sem headers de segurança, proxy "fail-open".** | `_shared/cors.ts:5`; `next.config.ts`; `proxy.ts:9-11` (em erro, a requisição passa sem checar sessão) | Superfície ampliada; páginas sem CSP/HSTS/X-Frame-Options; checagem de login que pode ser pulada. | CORS restrito ao domínio da Vercel; `headers()` no `next.config.ts` com CSP, HSTS, `X-Frame-Options: DENY`, `Referrer-Policy`; no `proxy.ts`, em erro redirecionar para `/login` (exceto `/api/health`). |
| S13 | **M** | **Erros internos devolvidos ao usuário.** `errorResponse(500, msg)` com a mensagem crua; `details` com payload do Orçafascio; mensagens do Postgres (`error.message`) repassadas à tela. | `orcafascio-cadastrar-orcamento/index.ts:883-895`; `actions.ts` (vários `return { error: …message }`) | Vaza estrutura interna e dificulta entender o que corrigir. | Mapear para mensagens de negócio (§3, F10) e logar o detalhe só no servidor, com `trace_id` na tela. |
| S14 | **M** | **Política de senha/sessão fraca.** `minimum_password_length = 6`, sem requisitos, `enable_signup = true` em sistema interno; nenhuma expiração por inatividade. | `supabase/config.toml:171,177-180` (conferir o mesmo no painel do projeto) | Contas fracas; auto-cadastro abre conta `orcamentista`. | Desligar signup (usuários só via admin), senha ≥ 12 com `lower_upper_letters_digits`, MFA para admin, *time-box* de sessão (ex.: 12 h) no painel de Auth. |
| S15 | **M** | **Sem limite de taxa** nas Server Actions e nas Edge Functions que chamam LLM e Orçafascio. | todas as funções | Custo de IA e bloqueio da conta Orçafascio por excesso de requisições. | Limite por usuário (tabela `rate_limits` ou Upstash) e no máximo 1 cadastro/proposta em andamento por licitação (lock: `UPDATE … WHERE status = 'X' RETURNING`). |
| S16 | **B** | **CSV com injeção de fórmula.** Descrições vindas do PDF/LLM vão para o CSV só com aspas. | `actions.ts:1484-1521` | `=`/`+`/`-`/`@` no início de uma descrição vira fórmula no Excel. | Prefixar `'` quando o campo começar com `= + - @`. |
| S17 | **B** | **Upload**: bucket aceita só PDF por MIME declarado (100 MB); não há verificação de *magic bytes* nem limite por usuário. | `migrations/20260507000007_storage_buckets.sql` | Arquivo malformado/pesado derruba o worker de extração (watchdog já trata o sintoma). | Checar `%PDF-` no servidor e limite diário por usuário. |

Pontos que estão **bem feitos** e devem ser mantidos: segredos no Vault com `read_vault_secret` restrito a `service_role`
(confirmado); `maskSecrets` no log de integrações; `service_role` só no servidor (`lib/supabase/admin.ts`); orçamento vazio
tratado como falha (`cadastrar-orcamento:610-678`).

---

## 3. Falhas funcionais do cadastro (o que reduz a acertividade)

| ID | Falha | Evidência | Comportamento esperado depois da correção |
|---|---|---|---|
| F1 | **O desconto incide sobre a mão de obra mesmo em composição própria, e o sistema chama isso de "exato".** `calcularProposta` procura `classe === 'MAO_DE_OBRA'`, mas o enum `classe_item_composicao` só tem `INSUMO, COMPOSICAO, MAT, EQUIPAMENTO`, e o prompt de extração também. O resultado é % MO = 0 em toda composição PRÓPRIA, com `metodo_mo = 'exato_propria'`. | `actions.ts:1278`; `migrations/20260507000001_extensions_and_types.sql:107-112`; `extracao-edital/prompt-v3.ts:57` | Adicionar `MAO_DE_OBRA` (e `MATERIAL`, `SERVICO`) ao enum e ao prompt; para SINAPI e similares, buscar a decomposição real (o Orçafascio expõe `RESOURCE_TYPE.MAO_DE_OBRA = 3` em `_shared/orcafascio-mybase.ts:22`). Sem decomposição, mostrar **"MO estimada"** e bloquear a geração até o orçamentista confirmar. |
| F2 | **O orçamento no Orçafascio não usa os preços do edital.** Só `code` + `qty` são enviados; o preço vem do banco de referência vigente no Orçafascio. Para "bater", existe o "Forçar total" (fator linear sobre **todos** os itens). | `cadastrar-orcamento/index.ts:597-605, 712-773`; `orcafascio-ajustar-total` | Cada item guarda **preço do edital × preço do banco**; a conferência (§4.5) mostra a divergência **por item** antes de salvar. Ajuste linear só com aprovação e justificativa registradas. |
| F3 | **Valores-padrão inventados quando falta dado.** BDI = 22 %; leis sociais = 113,78 %; mensalista = horista × 0,629; banco = `['SINAPI']`; UF = `PI`; data-base = "mês passado"; categoria fixa "Infraestruturas Esportivas - Reforma". | `cadastrar-orcamento/index.ts:167, 242-246, 313-319, 383, 493`; `actions.ts:1219` | Campo ausente = **bloqueio** com mensagem: "Informe o BDI do edital (cabeçalho, campo BDI %) antes de cadastrar". Nenhum default numérico. |
| F4 | **Salvamento parcial / não transacional.** `saveExtractionEdits` faz DELETE dos itens e depois UPSERT e INSERT dos subitens em chamadas separadas; se a 2ª falhar, o orçamento fica vazio. `importarExtracaoManual` apaga tudo antes de validar o resto e não confere o `update` do cabeçalho (BDI inválido é ignorado em silêncio). | `actions.ts:255-363, 664-719` | Uma função Postgres `salvar_revisao_orcamento(jsonb)` (RPC, 1 transação) que valida e grava tudo ou nada. |
| F5 | **Itens "fantasma" de extrações anteriores.** O DELETE do `saveExtractionEdits` filtra por `extracao_id`, mas o cadastro lê **todos** os itens da licitação (`cadastrar-orcamento:322-328`, `calcularProposta:1222-1229`). Itens antigos cujo `item_codigo` não existe na revisão nova continuam e entram no orçamento. | `actions.ts:255-259` vs. `cadastrar-orcamento/index.ts:322-328` | Itens pertencem a uma **revisão**; o cadastro lê só a revisão aprovada. |
| F6 | **Duplicidade "resolvida" escondendo o erro.** `item_codigo` repetido vira `1.1#2` automaticamente, sem avisar. | `actions.ts:267-276, 761-782` | Duplicidade = erro de validação listado ao usuário ("Item 1.1 aparece 2 vezes — linhas 14 e 15"). |
| F7 | **Sem bloqueio nem versionamento.** Revisão, cálculo e proposta funcionam em qualquer status (`calcularProposta` grava `valor_proposta_pavcon` em `finalizado`; a proposta é aceita em `finalizado`, linha `cadastrar-proposta:106`). Recadastrar sobrescreve `orcafascio_orcamento_base_id` e cria outro orçamento no Orçafascio. | `actions.ts:1352-1359`; `cadastrar-orcamento/index.ts:285-290, 846-855` | Revisão aprovada é imutável; alterar = nova revisão (§4.3). |
| F8 | **"Calcular" grava.** `calcularProposta` é uma prévia, mas persiste desconto e valor na licitação a cada clique (inclusive pelo `exportPropostaCSV`). | `actions.ts:1352-1359, 1480` | Prévia não grava; só "Gerar proposta" grava, junto com a revisão usada. |
| F9 | **Sem validação de servidor dos números.** Nada impede quantidade ≤ 0, preço negativo, `preco_total ≠ qtd × PU`, BDI 0 ou 900 %, unidade vazia ou serviço sem código. O `validateManualJson` só checa `item_codigo`, `nivel`, `tipo` e `descricao`. A quantidade nula vira 0 no envio (`qty: Number(c.quantidade ?? 0)`). | `actions.ts:432-451`; `cadastrar-orcamento/index.ts:604` | Regras de §4.1 rodando no servidor (RPC + `CHECK` no banco). |
| F10 | **Mensagens que não dizem o que corrigir.** Ex.: "Falha ao reinserir composições: duplicate key…", "Cadastro falhou (502): ajustarValor respondeu 500.", "Licitação está em \"erro\"". | `actions.ts` (vários); funções | Mensagem por regra: campo, linha/item, valor recebido, valor esperado e ação ("Item 3.2: quantidade 0. Informe a quantidade da planilha do edital, pág. 4"). |
| F11 | **Arredondamento indefinido e divergente.** Composições usam "truncar 2 casas" (`rounding_option: 2`); a proposta usa ponto flutuante sem arredondar; o total do edital é recalculado como `PU com BDI × qtd` em vez de `preco_total` do edital; o banco usa `NUMERIC(14,4)` para PU e `NUMERIC(14,2)` para total. | `cadastrar-orcamento:460`; `actions.ts:1263-1317` | Fórmula única (§4.2) com aritmética decimal (centavos inteiros) e a mesma regra no TS e no SQL, testada. |
| F12 | **Status alterados sem conferir erro.** Várias transições (`update({status})`) ignoram o retorno; se o trigger recusar, o fluxo segue como se tivesse mudado. | `cadastrar-orcamento:338-344, 846-855`; `actions.ts:889-899, 1033-1037` | Toda transição por uma RPC `transicionar_status(id, de, para)` que falha alto. |

---

## 4. Melhorias para um cadastro mais acertivo (na ordem pedida)

### 4.1 Regras de validação no servidor
RPC `validar_revisao(revisao_id)` (e as mesmas regras em `CHECK`/trigger), chamada antes de salvar e antes de cadastrar no Orçafascio:

| Regra | Bloqueia? |
|---|---|
| `tipo='servico'` ⇒ `codigo`, `fonte`, `unidade`, `quantidade > 0`, `preco_unitario_sem_bdi > 0` | Sim |
| `fonte` ∈ enum; unidade ∈ tabela `unidades` (m, m², m³, kg, un, h, vb, …) | Sim |
| `item_codigo` único na revisão; `pai` existe e é `grupo`; `nivel` = profundidade do código | Sim |
| `abs(qtd × PU_com_BDI − preco_total) ≤ 0,01` (por item, regra de truncamento do edital) | Sim |
| `PU_com_BDI = trunc(PU_sem_BDI × (1 + BDI), 2)` (±0,01) | Sim |
| `Σ preco_total dos serviços = valor_total_edital` (±0,01 × nº de itens) | Sim |
| BDI entre 0 e 60 %; leis sociais entre 0 e 200 %; desconto entre 0 e 100 % | Sim |
| Data-base presente e em formato `MM/AAAA` por banco | Sim |
| PRÓPRIA ⇒ ao menos 1 subitem e `Σ(coef × PU) ≈ PU_sem_BDI` (±1 %) | Aviso |
| Item com preço > 3× a mediana do mesmo código no acervo | Aviso |

### 4.2 Fórmula única de cálculo (`supabase/functions/_shared/calculo-orcamento.ts`, reutilizada pelo frontend)
```
custo_item          = trunc2(qtd × PU_sem_BDI)
PU_com_BDI          = trunc2(PU_sem_BDI × (1 + BDI))
total_item          = trunc2(qtd × PU_com_BDI)
total_orcamento     = Σ total_item
MO_item             = Σ(coef × PU) dos subitens classe MAO_DE_OBRA            (real; estimativa só com aceite explícito)
PU_prop_sem_BDI     = trunc2(PU_sem_BDI − (PU_sem_BDI − MO_unit) × desconto)
total_proposta      = Σ trunc2(qtd × trunc2(PU_prop_sem_BDI × (1 + BDI)))
regra de segurança  : total_proposta ≤ total_edital; cada PU_prop ≤ PU_edital
```
Operações em **centavos inteiros** (ou `decimal.js`), nunca em `number` binário. Uma tabela de casos (§6) roda no CI contra TS e SQL.

### 4.3 Composição travada por versão
- Nova tabela `orcamento_revisoes (id, licitacao_id, numero, status: rascunho|em_conferencia|aprovada|substituida, json_itens, hash_sha256, totais, criado_por, aprovado_por, aprovado_em)`.
- `composicoes_extraidas` ganha `revisao_id`; trigger impede UPDATE/DELETE quando a revisão está `aprovada`.
- "Editar orçamento aprovado" = `nova_revisao(origem)`, que copia para `rascunho`; a aprovada vira `substituida` só quando a nova for aprovada.
- `orcafascio_orcamento_base_id` e a proposta ficam **na revisão**, não na licitação. Recadastrar a mesma revisão é bloqueado (idempotência).
- Aprovação: papel `aprovador` (novo valor de `user_role`), diferente de quem cadastrou (`aprovado_por <> criado_por`).

### 4.4 Campos que aumentam a precisão
Por item: `origem_preco` (SINAPI/ORSE/cotação/próprio), `data_base` (MM/AAAA) e `uf_referencia` por item, `desonerado`,
`pagina_pdf` e `linha_pdf` (de onde veio), `produtividade` e `perda_%` nas composições próprias, `preco_banco_orcafascio` (o que o Orçafascio aplicou)
ao lado de `preco_edital`. No cabeçalho: `encargos_horista`, `encargos_mensalista` **separados** (hoje um é derivado do outro por 0,629) e BDI
detalhado (AC, S+G, R, DF, L, tributos) separado dos encargos.

### 4.5 Conferência antes de salvar/cadastrar
Tela "Conferência" que roda `validar_revisao` e mostra: itens sem preço, sem código, sem unidade; duplicados; divergência linha a linha
(qtd × PU ≠ total); soma ≠ total do edital; data-base ausente; códigos sem correspondência no Orçafascio (consulta prévia); total fora da faixa
esperada (± X % de orçamentos similares no acervo). O botão "Cadastrar no Orçafascio" só habilita sem bloqueios.
Depois do cadastro, ler o total do Orçafascio e comparar com o edital, **sem ajuste automático**.

### 4.6 Trilha de auditoria imutável
Tabela `orcamento_eventos (id bigserial, ocorreu_em, licitacao_id uuid SEM FK, revisao_id, usuario_id, acao, entidade, entidade_id, campo, valor_anterior jsonb, valor_novo jsonb, motivo, trace_id)`,
alimentada por **trigger** `AFTER INSERT/UPDATE/DELETE` em `licitacoes` (colunas financeiras e status), `composicoes_extraidas`, `composicao_propria_itens`, `orcamento_revisoes` e `orcafascio_code_mappings`.
`REVOKE UPDATE, DELETE` de todos os papéis e trigger `BEFORE UPDATE OR DELETE … RAISE EXCEPTION`. Ações de IA gravam `usuario_id` = quem acionou e `acao = 'ia:<ferramenta>'`.

---

## 5. Plano de correção

### Curto prazo (correções críticas, até 1 semana)
1. **S1, S2**: migração com `REVOKE` nas 3 funções e `security_invoker` na view.
2. **S3**: despublicar as 5 funções de teste/diagnóstico; worker com segredo de cron.
3. **Proposta 404 (P1, P2, P4)**: verificação estrita, `ajustarValor` só com 302 + leitura do total, não vincular cópia que não abre.
4. **S4**: `requireRole` + checagem de status em todas as Server Actions e Edge Functions que gravam.
5. **S5**: o servidor recalcula o valor da proposta; override manual só para admin, com motivo, e `≤ total do edital`.
6. **F1**: enum `MAO_DE_OBRA` + bloqueio da proposta quando a MO for estimada sem aceite.
7. **S11, S14**: `next` só interno; desligar signup; senha forte.

### Médio prazo (precisão do cálculo, 2 a 6 semanas)
1. Fórmula única (§4.2) com testes; aritmética decimal.
2. RPC transacional de salvamento (F4) + validação de servidor (§4.1) + mensagens por regra (F10).
3. Remover defaults inventados (F3) e trocar por bloqueios.
4. Corrigir a cópia da proposta pela rota 2023 (P3) ou gerar a proposta como orçamento novo com PU por item (em vez de ajuste linear).
5. Conferência pré-cadastro (§4.5) e comparação pós-cadastro.
6. Mapeamentos de IA só após aprovação (S7, S8).

### Longo prazo (governança, 1 a 3 meses)
1. Revisões versionadas e aprovação com segregação de funções (§4.3); novo papel `aprovador`.
2. Trilha imutável `orcamento_eventos` (§4.6); soft delete (S10).
3. Rate limit e lock por licitação (S15); headers de segurança e CORS restrito (S12).
4. Tipos gerados do banco (`supabase gen types`) no lugar de `SupabaseClient<any>` e CI com lint, testes e `supabase db lint`.
5. Fonte única de admin (`profiles.role`) e revisão trimestral de acessos.

---

## 6. Casos de teste mínimos

| # | Caso | Passos | Resultado esperado |
|---|---|---|---|
| T1 | Cadastro válido | Revisão com 3 serviços (SINAPI, ORSE, PRÓPRIA), BDI 22,12 %, totais coerentes | Validação sem bloqueios; revisão salva numa transação; total = Σ itens; evento registrado |
| T2 | Burlar o total (servidor) | Chamar `orcafascio-cadastrar-proposta` com `valor_proposta` > total do edital, ou incoerente com `desconto_percentual` | 422 "Valor da proposta diverge do cálculo da revisão aprovada"; nada criado no Orçafascio; tentativa registrada |
| T3 | Burlar o total (item) | Salvar item com `preco_total` ≠ qtd × PU | 422 com item, valor recebido e esperado |
| T4 | Usuário sem permissão | `visualizador` (e usuário com `ativo=false`) chama `saveExtractionEdits`, `resetToDraft` e `orcafascio-ajustar-total` | 403 nas três; dados intactos |
| T5 | Dono diferente | Orçamentista B edita licitação do orçamentista A | 403 (salvo se admin) |
| T6 | Revisão após aprovação | Aprovar revisão 1; tentar editar item | Bloqueado; "Criar revisão 2" gera cópia; a aprovada não muda; `orcafascio_orcamento_base_id` da revisão 1 preservado |
| T7 | Aprovador = cadastrador | Quem criou tenta aprovar | 403 |
| T8 | Arredondamento | `qtd = 3,333; PU = 10,005; BDI = 22,12 %` | `PU_com_BDI = 12,21`, `total = 40,69` (truncamento), igual em TS e SQL |
| T9 | Arredondamento acumulado | 500 itens com PU de 4 casas | Σ dos totais truncados = total do edital (±0,01 por item); proposta ≤ edital |
| T10 | Campo ausente | Cabeçalho sem BDI | Bloqueio "Informe o BDI do edital"; **não** usa 22 % |
| T11 | MO | PRÓPRIA com subitem `MAO_DE_OBRA` de R$ 40 em PU de R$ 100, desconto 10 % | `PU_prop_sem_BDI = 94,00` |
| T12 | Proposta 404 | Simular o Orçafascio respondendo 302 na verificação e 200 HTML no `ajustar_valor_passo_2` | Função responde erro, não grava `orcafascio_proposta_budget_id` e orienta a apagar a cópia |
| T13 | Anon key | Com só a anon key: `rpc('get_orcafascio_token')`, `select * from vw_dashboard_licitacoes` | Permissão negada nos dois |
| T14 | Trilha | Excluir licitação | Vira `arquivada`; eventos e auditoria preservados com `licitacao_id` |

---

## 7. O que não foi verificado
- A abertura do orçamento copiado no Orçafascio (P3): o host do Orçafascio não é acessível deste ambiente. Confirmar abrindo
  manualmente a cópia mais recente e capturando a requisição do botão "Copiar" na interface 2023.
- Configurações de Auth no **painel** do Supabase (o `config.toml` vale só para o ambiente local).
- Variáveis de ambiente na Vercel (ex.: `ADMIN_EMAILS`).
- `claudio-proxy/server.js` e `orcafascio-cadastrar-edital` foram lidos só nos trechos ligados ao orçamento.
