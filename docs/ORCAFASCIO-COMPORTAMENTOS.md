# Orçafascio — comportamentos confirmados em produção

O que o Orçafascio faz de verdade (nem sempre o que a documentação diz),
descoberto com orçamentos reais e de teste. Cada item diz onde o OrçaPav já
trata. Ao mudar uma integração, confira aqui antes.

## Insumos e composições próprias (MyBase, API paga)

| Comportamento | Onde o OrçaPav trata |
|---|---|
| `POST /base/mybase/resources` responde 201 mas **salva o preço zerado**, mesmo recebendo `pnd/pd/pndi/pdi` e `locals`. | `gravarPrecoInsumo` (`_shared/orcafascio-mybase.ts`): grava por `PUT /base/mybase/resources/{id}` com o corpo completo e confere relendo. Usado no Passo 1 (`upsertPricedResource`). |
| Insumo do MyBase **não entra dentro de composição própria**: `add-bases` com `MYBASE` responde "Base not found" (108 tentativas, nenhuma aceita). | Valor fechado / composição sem detalhamento vai ao orçamento como **insumo** (`kind: resource`, base `Emp`) no Passo 2 (`orcafascio-cadastrar-orcamento`). |
| Insumo SINAPI dentro de composição precisa do código com **8 dígitos** (`00004813`); com 4 dígitos dá "Resource not found". Composição SINAPI não leva zeros. | `codigoInsumo` (`orcafascio-cadastrar-edital`). |
| `add-items` recebe `{items: [...]}` — a função `addItemsToComposition` já embrulha; passe só a lista. | — |
| `find_by_code` de composição devolve `items[]` (banco, código, coeficiente), **exceto** quando a composição tem item ORSE: aí responde 500 e o fallback por listagem não traz itens. | Passo 1 compara o que já existe e manda só o que falta; nas composições com ORSE não consegue comparar. |
| `add-bases` numa composição que já tem itens responde 500. | Só chamado com a composição vazia. |

## Orçamento (site, sessão web)

| Comportamento | Onde o OrçaPav trata |
|---|---|
| Copiar orçamento: formulário "Copiar Orçamento" (`/orc/orcamentos/copiar?id=`) com `descricao`. POST vazio cria cópia que nunca abre (500). | `copyBudget` (`_shared/orcafascio-web-v2023.ts`). |
| "Ajustar valor" é um assistente de 5 passos. Tipo 3 "Somente Preços" **não mexe na mão de obra** (Acórdão 938/2014 TCU) — é o padrão da Pavcon. Tipo 4 "Ajuste RDC" desconta tudo — só quando o edital exige desconto linear. | `ajustarValorEstrito` com `tipo`; tela da proposta tem a caixa "O edital exige desconto linear?". |
| Com tipo 3 e desconto percentual, o total cai **menos** que o percentual (a MO fica igual). Ex.: 5% → 3,70% no total. | Conferência aceita "caiu, no máximo X%". |
| O POST de itens do orçamento responde 200 mesmo quando descarta o lote. | Passo 2 confere contando na `lista_de_itens` e reenvia. |

## Extração (planilha do edital)

- Muitas planilhas trazem só o PU **com** BDI; o sem BDI sai de com ÷ (1 + BDI).
- Linha "Planilha anexa"/"Verba"/sem código com preço vira **valor fechado**
  (composição própria `VF <item>`), para não sumir do orçamento.
- O total do edital é o juiz para escolher trechos/cópias da planilha.
- Bateria: `node --experimental-strip-types tests/bateria-consolidacao.mjs 3000 7`.

## Testar sem depender de ninguém

- Testes: `node --test --experimental-strip-types tests/*.test.mjs`.
- Função `orcafascio-teste-completo` (token de diagnóstico): `montar`
  (orçamento de teste completo), `desconto` (cópia + ajuste), `propria`
  (lê composição do MyBase), `insumo_proprio` (lê insumo), `preco_insumo`
  (grava preço de um insumo e confere).
