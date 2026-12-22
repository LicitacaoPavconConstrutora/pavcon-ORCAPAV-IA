# Análise do Orçafascio (app.orcafascio.com) — como a interface cadastra e lista itens

> Levantamento **somente leitura** feito em 22/12/2026 (≈18:10–19:10 UTC), pela Edge Function
> `orcafascio-inspecionar` (GET com a sessão da empresa) e por downloads diretos dos assets
> públicos (`/assets/*.js`, que não exigem login). Nenhum POST, nenhuma alteração no Orçafascio
> e nenhuma escrita no banco do OrçaPav.
>
> Legenda: **CONFIRMADO** = visto na resposta do servidor ou no código JS do próprio Orçafascio.
> **INFERIDO** = dedução a partir do que foi visto, ainda sem teste de escrita.

Complementa `docs/orcafascio-v2023-api.md` (fluxo de escrita já mapeado) e o código em
`supabase/functions/_shared/orcafascio-web-v2023.ts`.

---

## 0. Resumo executivo

1. **Existe um endpoint JSON que devolve todos os itens do orçamento**: `GET /orc/orcamentos/lista_de_itens?id={budget_id}`. É o que a tela do orçamento usa para montar a tabela. Árvore completa (etapas → subetapas → composições) com código, base, versão, quantidade e preços. **CONFIRMADO.** É o jeito certo de conferir o cadastro.
2. **O cadastro de itens é assíncrono.** O `POST /v2023/bud/budgets/{id}/items/` só enfileira o pedido e devolve `{"reload": false}`. O resultado chega depois, pelo ActionCable (o JS cita o serviço "apollo" e o callback `update_in_real_time`). Por isso o 200 não prova nada, e um lote rejeitado "some" em silêncio. **CONFIRMADO** pelo código JS. Que o lote inteiro seja descartado quando um item falha é **INFERIDO**.
3. **O orçamento "Simplício Mendes" (6b2991ab35ed4a89adb55743) está VAZIO**, e não com 24 itens como se supunha: `lista_de_itens` devolve `"items":{}`. Os 15 itens SICRO dele foram enviados com itemização inválida (`1.1#2`, `1.0#3`…). A tela do Orçafascio só aceita números e pontos. **CONFIRMADO** (banco OrçaPav + `validate.js`).
4. **A interface tem importação de planilha Excel e de PDF:** `/v2023/orc/orcamentos/{id}/excel_imports/new` e `/v2023/orc/orcamentos/{id}/pdf_import`. **CONFIRMADO** que os links existem no menu. Os formulários não puderam ser lidos: a `orcafascio-inspecionar` bloqueia caminhos com "import".
5. Há um **endpoint de busca** que diz se um código existe na base/versão configurada no orçamento e qual o preço: `GET /orc/orcamentos/{id}/composicoes/autocompletar.json?field=codigo&banco=SINAPI&classe=composicao&filtro=94287`. **CONFIRMADO.** Serve para pré-validar cada item antes de enviar.

---

## 1. Como a tela do orçamento carrega os itens (Q1)

### 1.1 Cadeia de carregamento — CONFIRMADO

- A página `/orc/orcamentos/{id}` (≈770 KB) **não traz as linhas**. Ela inclui vários scripts em
  `/assets/v2023/bud/budget/show/*.js`. Nomes achados: `main`, `budget_items`, `add_item`, `add_phase`,
  `search_items`, `validate`, `edit_item…`, `menu_…`, `table_c…`, `filter…`, `delete…`, `open…`,
  `unpric…`, `cde_modal`.
- `main-6cfde152…a6a8.js` (29 KB):

```js
jQuery(function() { LoadBudget(); });
LoadBudget = function() {
  if (SystemBase()) {
    var link = `/emp/base/bases/${PublicBaseId()}/budgets/${OrcamentoId()}/list_of_items`
  } else {
    var link = `/orc/orcamentos/lista_de_itens?id=${OrcamentoId()}`
  }
  jQuery.getJSON(link, function(budget) { SetNewTable(budget) });
}
SetNewTable = function(budget, id_focus) {
  ... Check_limits(budget.items_count, budget.prices.price_plus_bdi);
  Set_budget_items_list_start(budget.items)   // achata a árvore em budget_items_list
  Set_clusterize_items()                       // renderiza #contentArea .tr_item via Clusterize
  Budget_update_prices(budget.prices); Alert_if_there_are_unpriced_resources(budget) ...
}
```

- `budget_items-a1e27477…89d3.js` declara `var budget_items_list = []` e os helpers.
  `Set_budget_items_array_item` percorre `item.items` recursivamente.

### 1.2 Endpoint — CONFIRMADO

`GET https://app.orcafascio.com/orc/orcamentos/lista_de_itens?id={budget_id}`
(o servidor responde com `application/vnd.api+json`)

Formato da resposta:

```json
{
  "id": "<uuid do orçamento no motor novo>",
  "old_budget_id": "6b292dd388186a2113059680",
  "rounding_option": 1,
  "items": {
    "<uuid etapa>": {
      "id": "...", "kind": "phase", "descr": "RUA 07", "qty": "1.0", "itemization": "8",
      "items": {
        "<uuid subetapa>": { "kind": "phase", "descr": "PAVIMENTAÇÃO", "items": {
          "<uuid item>": {
            "kind": "composition", "base": "SINAPI", "code": "94287",
            "base_id": "6a7c9ffea5809148bc92c1af", "base_version": "07/2026",
            "itemization": "8.2.4", "qty": "103.2", "unity": "M",
            "price": "36.86", "price_plus_bdi": "45.01", "total_price_plus_bdi": "4645.03",
            "parent_id": "...", "previous_id": "...", "order": 4, "table_index": 69,
            "tags": {"system-with_divergent_version": {}}, "created_at": "2026-12-21 13:47:08 +0000", ...
          } } } } } },
  "prices": {"price": "...", "price_of_bdi": "...", "price_plus_bdi": "...", ...},
  "timeline": {...}, "free_itemization": null, "mask_itemization": false,
  "unpriced_resources": [], "locations": [], "incremental_baseline_at": "..."
}
```

Observações:
- `items` é um **objeto** (mapa id → item), não um array. Os filhos ficam em `items` dentro de cada item.
- Não aparece `items_count` na raiz (o JS lê `budget.items_count`, mas nas respostas vistas ele não veio). Para saber o total, percorra a árvore e conte.
- `prices.price_plus_bdi` dá o total do orçamento com BDI.
- `unpriced_resources` lista os insumos sem preço.
- `base_id` gravado é sempre um ObjectId de 24 hex, e nunca o UUID enviado pelo OrçaPav: o servidor resolve a composição pelo par base+código.

### 1.3 Teste nos orçamentos conhecidos — CONFIRMADO

| budget_id | tamanho da resposta | itens |
|---|---|---|
| 6b292dd388186a2113059680 | 91 KB | **tem itens** (RUA 07 → PAVIMENTAÇÃO → 94287 …) |
| 6abd00a8e4119d92a518b042 | 271 KB | **tem itens** (inclui `"base":"Emp"`) |
| 6ab2deaacc8b346a51ac607f | 135 KB | **tem itens** (SINAPI, ORSE, `Emp`) |
| 6b2991ab35ed4a89adb55743 (Simplício Mendes) | 675 B | **VAZIO** — `"items":{}`, totais 0,00 |
| 6b2a95361041788dbe010dd5 (VARZEA BRANCA TESTE) | 675 B | **VAZIO** |
| 6b297b510539289ab38457f1 ("teste") | 675 B | **VAZIO** |

Regra prática: `"items":{}` e `prices.price_plus_bdi == "0.0"` → orçamento vazio.

### 1.4 Outros GETs úteis (somente leitura)

- `GET /v2023/orc/orcamentos/{id}/get_report_data` → `resource_types`, `levels_of_phases` (já usado).
- `GET /v2023/orc/orcamentos/{id}/analise_geral.json` → contagem de divergências e itens sem preço (já usado).
- `GET /v2023/orc/orcamentos/{id}/resources` → página de insumos (HTML do servidor).
- `GET /v2023/orc/orcamentos/{id}/items/get_all_item_versions?…` → versões de um item (precisa de parâmetros).
- Para "SystemBase" (base pública): `/emp/base/bases/{public_base_id}/budgets/{id}/list_of_items`.
- Testados e **inexistentes (404)**: `/v2023/bud/budgets/{id}/items(.json)`, `/v2023/orc/orcamentos/{id}/items(.json)`, `/v2023/bud/budgets/{id}(.json)`. Já `/v2023/orc/orcamentos/{id}.json` redireciona para a página HTML.

> ⚠️ Em `main.js`, **excluir item é um GET**: `GET /v2023/bud/budgets/{id}/items/{item_id}/delete?process_id=…`.
> Nunca chamar isso em diagnóstico. A `orcafascio-inspecionar` já bloqueia "delete".

---

## 2. Como a interface adiciona itens e importa planilha (Q2)

### 2.1 Adição manual (o que a tela faz) — CONFIRMADO (`add_item.js`, `add_phase.js`, `search_items.js`, `validate.js`)

1. **Busca**: `GET /orc/orcamentos/{id}/composicoes/autocompletar.json?field={codigo|descricao}&banco={BASE}&classe={composicao|insumo}&filtro={texto}`
   - Exige pelo menos 3 caracteres. Opcionais: `search_behavior_log_id`, `search_behavior_should_track`.
   - Resposta: um array de `{id, base, codigo, banco_id, descricao, unidade, data, pr_unitario, value}`.
   - Exemplo real: `banco=SINAPI&filtro=94287` no orçamento 6b2991 →
     `{"id":"69c6665879824b71029b856c","base":"SINAPI","codigo":"94287","banco_id":"","data":"01/2026","pr_unitario":"36,03",…}`.
   - Composições próprias: `banco=Emp` (por exemplo `filtro=7172E9` → `7172E9_02`, `7172E9_03`, com `"base":"Emp"` e `"banco_id":""`). Com `banco=MYBASE` a resposta é `[]`.
   - Quando falta preço para a UF, `pr_unitario` vem como `"sem valor para PI"` (visto em códigos SBC do orçamento "teste").
2. **Montagem da linha nova**: o JS grava, na `<tr class="new">`, os atributos `data-kind`, `data-base`, `data-code`,
   `data-descr`, `data-unity`, `data-public_banco_id` (= `banco_id` da busca) e `data-base_id`.
   - Em `search_items.js`, quando `search_base == "Emp"`, o valor vira `"Próprio"` antes de ir para `data-base`.
   - O template de resultado grava o id em `data-search_id`, mas o clique lê `data-search_base_id`, que não existe. Com isso `base_id` cai no fallback `base_id ||= tr_new.attr('data-id')`, que é o id client-side da linha. **Ou seja: a própria UI manda um id local em `base_id`.** Mandar UUID, como o OrçaPav faz, é equivalente.
3. **Envio** (`SaveNemItem_post`):

```
POST /v2023/bud/budgets/{id}/items/          (jquery_post_real_time)
authenticity_token=…
process_id=<uuid>                           ← a UI sempre manda; o OrçaPav não manda
new_items[i][kind]=composition|resource|phase
new_items[i][itemization]=4.2
new_items[i][base]=SINAPI | Emp/Próprio | …  (composição/insumo)
new_items[i][base_id]=<id local>
new_items[i][public_banco_id]=<banco_id da busca, normalmente "">
new_items[i][code]=88316
new_items[i][qty]=10                        (0 se o orçamento é "transfere_gov")
new_items[i][mask_itemization]=…            (só quando o orçamento usa máscara)
new_items[i][descr]=COBERTURA               (só para phase)
```

   - **Etapas** (`add_phase.js`) enviam apenas `kind, itemization, descr, qty, mask_itemization`. **Não existe `parent_descr`** na UI: a hierarquia sai só da itemização (`8.2` é filha de `8`). O `parent_descr` que o OrçaPav envia é ignorado ou desnecessário (INFERIDO).
   - **Validação no cliente** (`validate.js`): itemização e código são obrigatórios. A itemização, por nível, precisa ser numérica: `"Um Item só pode ser formado por NÚMEROS e PONTOS (exemplo: 10.3.11)"`. A única exceção é quando o orçamento tem `free_itemization`. A UI também descarta linhas sem `descr`.
4. **Resultado**: chega pelo ActionCable (`Update_budget_item_table(data)` com `data.items_change.items_add/items_replace/ids_delete/items_itemization`, `data.prices`, `data.process_id`). O comentário do código diz: *"o apollo transmite pelo callback update_in_real_time e o orcafascio transmite de novo a resposta"*. A resposta HTTP do POST não traz nada útil.

### 2.2 Importação de planilha / PDF — CONFIRMADO que existe; formulário NÃO lido

No menu do orçamento (mesmo bloco de "Copiar Orçamento") há links com a classe `analitycal-import`:
- `GET /v2023/orc/orcamentos/{id}/excel_imports/new` → importação de planilha Excel (analítica).
- `GET /v2023/orc/orcamentos/{id}/pdf_import` → importação a partir de PDF.

A `orcafascio-inspecionar` recusa qualquer caminho com "import", por isso não deu para ver os campos, o
formato aceito nem a planilha-modelo. **Pendência:** liberar na função só o GET de
`/v2023/orc/orcamentos/{id}/excel_imports/new` (é só um formulário) e ler o `<form>` (action, `name`s,
link do modelo .xlsx). Se o Excel aceitar a planilha analítica com códigos/bases, pode ser um caminho
mais robusto que o `new_items` (INFERIDO, a validar).

### 2.3 Criação do orçamento — CONFIRMADO

`GET /orc/orcamentos/new` traz `form#new_orc_orcamento action="/orc/orcamentos"`. Campos nos primeiros 60 KB:
`orc_orcamento[version_2023]`, `[codigo]`, `[descricao]`, `[cliente_id]`, `[standard_category_name]`,
`obra[escolha|id|descricao|data_inicio|data_termino]` e `cliente[…]`. O formulário de cliente usa
`action=/orc/orcamentos/create_cliente`. Os demais campos de `orc_orcamento[...]` ficam mais adiante na
página e não foram extraídos.

---

## 3. Proposta: copiar orçamento e ajustar valor (Q3)

### 3.1 Copiar — CONFIRMADO (modal `#modal-copy-budget` na página do orçamento)

```
POST /orc/orcamentos/copiar?id={budget_id}
utf8=✓ & authenticity_token=… & descricao=<texto>
```
- O único campo do formulário é `descricao` (padrão: `"Cópia de: <descrição original>"`).
- O audit log mostra resposta `302 → /orc/orcamentos/{novo_id}`.
- O `copyBudget` do OrçaPav não envia `descricao`, e mesmo assim funcionou (302 no log). Mesmo assim, vale enviar `descricao` explícita, por exemplo `"Proposta inicial – <edital>"`.
- Há também `#modal-send-copy` ("Enviar Cópia para Outro Usuário"), que não interessa aqui.

### 3.2 Ajustar valor — parcialmente CONFIRMADO

- No menu existe o link `GET /v2023/orc/orcamentos/{id}/ajustar_valor_passo_1` (página, não modal).
- O passo 2 já usado pelo OrçaPav é `POST /v2023/orc/orcamentos/{id}/ajustar_valor_passo_2` com `final_price`. A resposta esperada é 302; 200 significa que voltou o formulário.
- O formulário do passo 1 (campos além de `final_price`, opções de "não incidir sobre MO", arredondamento etc.) **não foi lido**, porque a `orcafascio-inspecionar` bloqueia "ajust". **Pendência:** liberar só o GET de `ajustar_valor_passo_1` para ler o `<form>`.
- Depois de ajustar, confira com `lista_de_itens` (`prices.price_plus_bdi`) do orçamento copiado. Não use o status HTTP como prova.

---

## 4. Modais de bases, BDI e encargos (Q4) — CONFIRMADO (nomes de campo vistos)

**Bases** (`#modal-edit-bases`, `form action=/v2023/bud/budgets/{id}/update_bases`):
- `atualizar_composicoes` (radio; o value é um JSON escapado).
- Para cada banco: `{BANCO}_exibir_relatorio` (checkbox, `true`), `{BANCO}_estado` (select de UF, só para bancos com estado), `{BANCO}_data` (select `mm/aaaa`) e `{BANCO}_rounding_option` (`999` = padrão do orçamento, `1` = truncar 2 casas, `3` …).
- A tela marca o banco com `id="link_add_{BANCO}"` e `relatorio="true"` quando ele está ativo no orçamento. Existe `link_add_Emp` (base própria) e **não existe** `link_add_MYBASE`.
- Exemplo: no 6b2991 o select `SINAPI_data` tem `data-version="01/2026"`. A busca `autocompletar` lá devolve SINAPI com `"data":"01/2026"`, enquanto o 6b292dd3 usa `base_version` `07/2026`.
- Resposta do POST (audit log): `{"success": true, "redirect_url": …}`.

**BDI** (`#modal-edit-bdi`, `form.form-bdi action=/orc/orcamentos/update_bdi?id={id}`, **sem /v2023**):
- `no_final` (radio `false` = sobre o preço unitário da composição, recomendado pelo TCU; `true` = no final).
- `bdi_manual`, `base_bdi`. Resposta 302.

**Leis sociais** (`#modal-edit-leis-sociais`, `form#form-leis-sociais action=/v2023/orc/orcamentos/update_leis_sociais?id={id}`):
- `desonerado`, `charge_manual` (radio com `data-toggle` = manual/tabela), `charge_hourly`, `charge_monthly`, `horista`, `mensalista`.
- `horista`/`mensalista` são selects com ids de encargos. Exemplo: `6a9183a895eaee09d84013e5` = "SINAPI PI - HORISTA - ONERADO 05/2026 - 114,54%", com `data_percentage_burdened` e `data_percentage_unburdened`. Resposta 302.

Outros formulários da página: `update_fit` (`/v2023/bud/budgets/{id}/update_fit`), `sincronizar_com_base_emp`,
`compatibilizacao_de_bases_selecionadar_substitutos` (GET), relatórios (`/v2023/orc/orcamentos/{id}/relatorios/*.xlsx`,
`/v2023/bud/budgets/{id}/reports/compositions.xlsx`, POST).

---

## 5. Minha base / composições próprias (Q5)

- Links do menu principal: `/banco/composicoes`, `/banco/emp/composicoes/new` (Criar Composição),
  `/banco/insumos`, `/banco/emp/insumos/new` (Criar Insumo), `/banco/insumo/grupo`, `/bdi`,
  `/charge_compositions`, `/clientes`. **Não foram abertos**: estão fora dos prefixos que a
  `orcafascio-inspecionar` aceita (`/orc/`, `/v2023/`, `/bud/`).
- **No orçamento, a base própria se chama `Emp`** (exibida como "Próprio"). CONFIRMADO em três fontes: `lista_de_itens` (`"base":"Emp"`), `autocompletar` (`banco=Emp`) e os ids `link_add_Emp`.
- O OrçaPav envia `base=MYBASE` e `public_banco_id=<ObjectId da composição>`. Mesmo assim, no 6abd00a8 (30/09) e no 6ab2deaa (22/09), as composições próprias **entraram** e foram gravadas como `"base":"Emp"`, com código `XXXXXX_…` (prefixo da licitação) e `created_at` no mesmo segundo do lote. Então `MYBASE` é aceito pelo servidor, que o converte. **CONFIRMADO.** Uma delas ficou com `"price":"0.0"`.
- As composições próprias das três licitações vazias **existem** na base Emp com o código esperado. Exemplos: `7172E9_02` / `7172E9_03` (ids 6b29764e…, 6b29765c…, iguais a `orcafascio_composition_id`), `25FBB0_C1151_ADAP` e `178B32_SANTO_ANTONIO`. Ou seja, a falta da composição própria **não** explica os lotes vazios.
- Na UI, `public_banco_id` vem do `banco_id` da busca e é `""` tanto para `Emp` quanto para SINAPI. O OrçaPav é o único que coloca o id da composição nesse campo. Funcionou em setembro, mas foge do padrão da UI (INFERIDO: o mais seguro é enviar `""`).

---

## 6. Por que um lote `new_items` some em silêncio (Q6)

**Fatos (CONFIRMADOS):**
- O POST de itens é assíncrono (fila → apollo → ActionCable). O `{"reload": false}` volta sempre, mesmo que o processamento depois falhe.
- Os três orçamentos vazios receberam o mesmo fluxo dos que deram certo. No audit log, `update_bases` → 200 `{"success":true}`, `update_bdi` → 302, `update_leis_sociais` → 302 e `items` → 200 `{"reload":false}`, tudo em ≈1 s, nos que funcionaram e nos que não funcionaram.
- O log não guarda os valores enviados, só os nomes dos campos (`request_payload.field_names`).

**Problemas encontrados nos dados enviados (do banco do OrçaPav):**

| Orçamento | Problema | Evidência |
|---|---|---|
| Simplício Mendes (6b2991) | **15 de 24 itens com itemização não numérica** (`1.0#2`, `1.1#2`, `1.1#3`…). O edital tem lotes com numeração reiniciada, e o extrator acrescentou `#n` | `composicoes_extraidas.item_codigo`; `validate.js` proíbe isso na UI |
| VARZEA BRANCA TESTE (6b2a95) | 1 serviço com quantidade 0 | `quantidade <= 0` |
| "teste" (6b297b) | nada óbvio. Códigos SBC existem, mas "sem valor para PI" (12/2026) | `autocompletar.json` |

**Hipóteses (INFERIDAS, por ordem de probabilidade):**
1. O motor processa o lote numa única transação: um item inválido (itemização fora do padrão, quantidade 0, código não encontrado na base/versão configurada, base não ativa) derruba o lote inteiro. Isso bate com "tudo ou nada" nos três casos.
2. Itemização com `#` ou duplicada quebra a montagem da árvore (`parent_id`/`previous_id`).
3. Corrida: `update_bases` também troca composições em segundo plano ("os insumos e composições serão alterados automaticamente"), e os itens chegam ≈0,3 s depois. Nos casos bons o intervalo foi o mesmo, então é menos provável.
4. Ausência de `process_id` e dos cabeçalhos de XHR. Os lotes bons também saíram sem eles, então é pouco provável, mas é barato alinhar com a UI.

Para separar as hipóteses sem adivinhar: em um orçamento de teste, enviar lotes pequenos (por exemplo um item válido + um com `#`) e conferir com `lista_de_itens`.

---

## 7. Recomendações para o OrçaPav

1. **Verificação obrigatória pós-cadastro com `lista_de_itens`.**
   - Depois do POST de itens, consultar `GET /orc/orcamentos/lista_de_itens?id={id}` a cada 3–5 s, por até 60–90 s, até que a contagem (percorrendo `items` recursivamente; `kind` = phase/composition/resource) chegue ao esperado.
   - Só marcar `fase1_concluida` se: número de composições == enviado; `prices.price_plus_bdi > 0`; nenhuma itemização faltando.
   - Guardar o JSON (ou um resumo) no log.
   - Substitui a heurística atual por `get_report_data`/`resource_types`.
2. **Normalizar a itemização antes de enviar.** Só `^[0-9]+(\.[0-9]+)*$`, sem duplicatas. Quando o edital tem lotes com numeração reiniciada (`#2`, `#3`), criar uma etapa raiz por lote (`1`, `2`, `3`…) e renumerar os filhos (`2.1`, `2.1.1`…), ou prefixar com o número do lote. Barrar o envio se sobrar algum item fora do padrão.
3. **Pré-validar cada código** com `GET /orc/orcamentos/{id}/composicoes/autocompletar.json?field=codigo&banco={BASE}&classe=composicao&filtro={código}`, depois do `update_bases`.
   - Exigir correspondência exata de `codigo`.
   - `pr_unitario` "sem valor…" ou `"0,0"` vira aviso.
   - Ausência vira erro do item, com o motivo para o orçamentista, em vez de derrubar o lote.
   - Para composição própria, usar `banco=Emp` (`banco=MYBASE` devolve `[]`).
4. **Lotes menores** (uma etapa raiz por POST, ou até cerca de 50 itens), cada um verificado em seguida. Um item ruim deixa de zerar o orçamento inteiro, e dá para saber qual lote falhou.
5. **Alinhar o payload com a UI:** enviar `process_id` (UUID) e `X-Requested-With: XMLHttpRequest`; deixar de enviar `parent_descr` (não existe na UI); `qty > 0` obrigatório para composições; para composição própria, testar `base=Emp` com `public_banco_id=""` contra o formato atual (`MYBASE` + id), que também funciona. Manter o UUID em `base_id`: a própria UI manda um id local.
6. **Proposta (inicial/readequada):**
   - Copiar com `POST /orc/orcamentos/copiar?id=` + `descricao` explícita e ler o id do `Location` (302).
   - Conferir com `lista_de_itens` que a cópia tem a mesma contagem de itens.
   - Ajustar com `ajustar_valor_passo_2` (`final_price`) exigindo 302.
   - Conferir de novo com `lista_de_itens` que `prices.price_plus_bdi` bate com o valor-alvo, dentro de uma tolerância de centavos.
7. **Ampliar a `orcafascio-inspecionar` (só leitura)** para permitir dois GETs de formulário hoje bloqueados pelas palavras "import"/"ajust": `/v2023/orc/orcamentos/{id}/excel_imports/new` e `/v2023/orc/orcamentos/{id}/ajustar_valor_passo_1`. Também seria útil aceitar `/banco/` (Minha Base) e devolver trechos centrados no match do `grep`: hoje cada linha é cortada nos primeiros 400 caracteres, e o HTML do Orçafascio vem em linhas de centenas de KB. Com isso dá para avaliar a importação Excel como alternativa ao `new_items`.
8. **Nunca** chamar `GET /v2023/bud/budgets/{id}/items/{item}/delete`: exclusão via GET.

---

## Apêndice — método e limitações

- A `orcafascio-inspecionar` devolve só os 400 primeiros caracteres de cada linha que casa com o `grep`, e as páginas vêm minificadas em poucas linhas enormes. Para extrair nomes de arquivos JS e links profundos, usei o `grep` como oráculo booleano: expressões regulares com prefixos crescentes e busca binária por caractere, dentro de funções temporárias `pg_temp`, sem persistência. Os assets achados assim foram baixados direto (são públicos):
  - `/assets/v2023/bud/budget/show/main-6cfde152a59e0c2c9a588eb4e2ce008ae1d16d96267d60922126e398851ea6a8.js`
  - `/assets/v2023/bud/budget/show/budget_items-a1e274776ecfd54e70c7aa5bcfaa0fd97a7016e7e0b97906fee681ff248d89d3.js`
  - `/assets/v2023/bud/budget/show/add_item-ad5f05833931a7f58f429b9a3e764dd43500c19e8d162152d4b11a487e1a86fb.js`
  - `/assets/v2023/bud/budget/show/add_phase-b33df3f32e92fd25f87ea01daee454f73f16b070ff0b72befdd00eadb0be2c03.js`
  - `/assets/v2023/bud/budget/show/search_items-7c618cb76da58681e6d9b3e968aea81fc74d7e9d794afd51b571f3bf7336612f.js`
  - `/assets/v2023/bud/budget/show/validate-beea588ad66d054a27d4688c4d6a0494c922571f8ae9052f27d6f48800f19477.js`

  Os digests mudam a cada deploy do Orçafascio.
- Não foi possível ler: o formulário da importação Excel/PDF, `ajustar_valor_passo_1` e as páginas `/banco/*`.
- A função `jquery_post_real_time` (cabeçalhos exatos do POST da UI) não foi localizada: não está em `application.js`, nem em `main`/`add_item`.

## Adendo 22/12/2026 (noite) — telas lidas com a inspeção ampliada

### Ajustar valor (base da proposta readequada) — CONFIRMADO
`GET /v2023/orc/orcamentos/{id}/ajustar_valor_passo_1` mostra o formulário que envia
`POST /v2023/orc/orcamentos/{id}/ajustar_valor_passo_2` com:

| Campo | Valores | Significado |
|---|---|---|
| `type` | `1` | Preços e coeficientes (ajuste linear): preços de todos os insumos exceto mão de obra + coeficientes de MO |
| | `2` | Somente coeficientes (ajuste linear) |
| | `3` (padrão) | **Somente preços**: preços de todos os insumos, **exceto mão de obra** (Acórdão 938/2014 TCU) |
| | `4` | Ajuste RDC: preços de todos os insumos, incluindo mão de obra |
| `report_pct` | `true` (padrão) / `false` | ajustar em porcentagem / em valor absoluto (R$) |
| `final_price` | ex.: `1.975.068,36` | novo valor final, **formato brasileiro** (campo com máscara `mask-preco`) |
| `discount` | `true` (padrão) / `false` | descontar / acrescentar X% |
| `pct` | ex.: `10,00` | porcentagem |

O tipo 3 é exatamente a regra da proposta readequada da Pavcon (desconto não incide
sobre a mão de obra).

**Divergência com o OrçaPav:** `_shared/orcafascio-web-v2023.ts` (ajustarValor /
ajustarValorEstrito) envia só `final_price`, em formato `1975068.36`. Com o padrão
`report_pct=true`, o Orçafascio trabalha em porcentagem e o valor final enviado pode
ser ignorado ou lido errado (ponto como separador de milhar). Provável causa dos
"orçamentos corrompidos" no ajuste automático citados no código.
Recomendação: enviar `type=3`, `report_pct=true`, `discount=true`, `pct=<desconto
em formato brasileiro>`, ou `report_pct=false` + `final_price` em formato brasileiro.
Ainda não confirmado: se o passo 2 aplica direto ou mostra uma prévia que exige mais
um envio (o passo 2 é POST e não pode ser lido pela inspeção).

### Importar planilha — CONFIRMADO
`GET /v2023/orc/orcamentos/{id}/excel_imports/new` ("Importar composições analíticas"):
formulário multipart `POST /v2023/orc/orcamentos/{id}/excel_imports?importar_analitico=true`
com o arquivo no campo `arquivo` (`.xls`/`.xlsx`). Modelo oficial em
`/documents/modelo_analitico.xlsx` ("Modelo Importador Analitico.xlsx"): importa
composições analíticas com preço unitário direto no orçamento. Caminho alternativo
ao `new_items` a avaliar (colunas do modelo ainda não lidas).

## Adendo 22/12/2026 (noite) — causa dos orçamentos vazios

**Todo lote com composição própria enviada como `base=MYBASE` é descartado inteiro; o
mesmo lote sem elas entra.** Evidências (todas lidas no Orçafascio):

| Orçamento | Composição própria no lote | Resultado (`lista_de_itens`) |
|---|---|---|
| 6abd00a8 (30/09) e 6ab2deaa (22/09) | sim | entraram, gravadas como `"base":"Emp"` |
| 6b292dd3 (21/12 13h47) | não (49 SINAPI) | entrou |
| 6b297b51 "teste", 6b2991ab Simplício, 6b2a9536 Várzea | sim | vazios |
| 6b2acabf Jaguaribe | 1º lote com próprias, reenvio sem elas, próprias uma a uma | 274 composições e 27 etapas, **nenhuma própria**: entrou só o reenvio |

Nenhum cadastro com composição própria entre 30/09 e 21/12 — a mudança do lado do
Orçafascio aconteceu nesse intervalo (o POST de itens passou a ser assíncrono, motor "apollo").

Como a tela envia uma composição própria (código dos assets públicos):
- `search_items.js`: ao clicar no resultado da busca, grava `data-base = valor['base']`
  (= `"Emp"`), `data-public_banco_id = valor['banco_id']` (= `""`), `data-code = codigo`.
- `add_item.js` (`SaveNemItem_post`): `POST /v2023/bud/budgets/{id}/items/` com
  `process_id` e `new_items[i]{kind, itemization, base, base_id, public_banco_id, code, qty}`.
- `autocompletar.json?banco=Emp&filtro=25FBB0_C1151` acha a composição da Várzea
  (`{"id":"6b2a9531…","base":"Emp","banco_id":"",…,"pr_unitario":"191,05"}`);
  com `banco=MYBASE` devolve `[]`.

O OrçaPav mandava `base=MYBASE`, `public_banco_id=<id da composição>` e nenhum
`process_id`. Corrigido para `base=Emp`, `public_banco_id=""` e `process_id` por envio
(igual à tela). Falta confirmar num cadastro real.
