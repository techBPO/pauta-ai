# Spec 008 — MCP somente leitura

Um cliente MCP local consulta dados de reuniões autorizadas no Pauta. Cada processo opera no workspace selecionado pelo usuário, com uma sessão individual do Pauta. A API verifica a sessão e as permissões atuais a cada consulta.

| Fatia | Entrega |
| --- | --- |
| 1 | `search_meetings` com trechos finais, reunião, segmento e timestamps |
| 2 | `get_meeting`, `list_decisions` e `list_action_items` com as mesmas permissões |

## Fatia 1 — Busca por stdio

- O cliente inicia um processo local e negocia o protocolo MCP por `stdio`. O processo expõe apenas `search_meetings`. A ferramenta aceita `query` e `limit` opcional (1 a 12, padrão 8).
- A ferramenta chama `POST /v1/search` no endereço configurado para o processo. A consulta usa busca híbrida quando a API tem o modelo local configurado e busca textual nos demais casos. O resultado traz `items` com IDs, título e data da reunião, trecho final e início e fim em milissegundos.
- A busca deriva a identidade da sessão Pauta e autoriza antes de ranquear. O processo usa um único workspace, definido na inicialização. Revogar a sessão ou remover o acesso à reunião ou ao workspace afeta as chamadas seguintes. A ferramenta não guarda resultados e o processo não registra consultas, trechos nem credenciais.

### Configurar o cliente local

Instale as dependências do monorepo com `pnpm install --frozen-lockfile`. Configure o cliente para iniciar `node` (22.18 ou mais recente) com um único argumento, o caminho absoluto para `apps/api/src/mcp/main.ts` no checkout. Passe as variáveis abaixo ao processo local.

| Variável | Valor |
| --- | --- |
| `PAUTA_MCP_API_URL` | Origem da API Pauta, por exemplo `http://127.0.0.1:3333` no desenvolvimento. Use HTTPS fora do loopback. |
| `PAUTA_MCP_WORKSPACE_ID` | UUID de um workspace que aparece em `GET /v1/workspaces` para a sessão. |
| `PAUTA_MCP_ACCESS_TOKEN` | `accessToken` individual da API Pauta, emitido por `POST /v1/auth/login`. Passe-o pelo ambiente do processo de um cliente de confiança. |

Quando o token expirar, forneça um novo e reinicie o processo MCP. O cliente recebe os trechos retornados pela ferramenta e aplica suas próprias políticas de tratamento do conteúdo.

### Aceite

Um cliente do SDK inicia o processo por `stdio` e encontra somente `search_meetings`. Com PostgreSQL descartável, a busca deve retornar o trecho esperado e seu timestamp, ignorar reuniões privadas de outra pessoa e reuniões de outro workspace, e negar consultas subsequentes após revogação da sessão ou remoção do membro. A alteração de conteúdo inacessível deve preservar o resultado autorizado. Execute `pnpm verify` com o banco descartável configurado.
