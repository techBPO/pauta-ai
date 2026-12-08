# Spec 009 — Piloto Octanis

| Fatia | Entrega |
| --- | --- |
| 1 | Painel web autenticado com seleção de workspace e lista de reuniões |
| 2 | Instalador Windows assinado e distribuição para o piloto, conforme a decisão da [issue #8](https://github.com/techBPO/pauta-ai/issues/8) |
| 3 | Uso por duas semanas na Octanis e registro dos resultados |

## Fatia 1 — Painel web

Uma pessoa com conta Pauta entra em `apps/web`, seleciona um workspace e consulta a lista paginada das reuniões que pode ler. A lista mostra título, início, status e visibilidade. A API aplica as mesmas regras de membership e visibilidade usadas pelo desktop. O painel envia o token de acesso somente à API Pauta na mesma origem.

O painel mantém o token em memória e volta ao login quando a sessão expira, a API devolve 401 ou a pessoa sai. Alterar o workspace remove a lista anterior imediatamente. Respostas que chegam após a troca de workspace ou o logout são descartadas.

### Executar

- Inicie a API Pauta na porta local 3333 com uma base descartável preparada e uma conta de teste. A partir da raiz, o ponto de entrada é `node apps/api/src/index.ts`.
- Rode `pnpm --filter @pauta/web dev` e abra `http://127.0.0.1:5173`. Em desenvolvimento, o Vite encaminha `/v1` para a API local.
- Para gerar os arquivos estáticos, rode `pnpm --filter @pauta/web build`. Sirva `apps/web/dist` na mesma origem HTTPS que encaminha `/v1` para a API Pauta.
- Rode `pnpm verify` com PostgreSQL e Redis descartáveis. Os testes de interface cobrem login, paginação, logout, expiração sinalizada pela API e respostas fora de ordem na troca de workspace.
