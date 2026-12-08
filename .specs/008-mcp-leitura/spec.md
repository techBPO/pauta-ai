# Spec 008 — MCP somente leitura

Um cliente MCP local consulta dados de reuniões autorizadas no Pauta. Cada processo opera no workspace selecionado pelo usuário, com uma sessão individual do Pauta. A API verifica a sessão e as permissões atuais a cada consulta.

| Fatia | Entrega |
| --- | --- |
| 1 | `search_meetings` com trechos finais, reunião, segmento e timestamps |
| 2 | `get_meeting`, `list_decisions` e `list_action_items` com as mesmas permissões |

## Fatia 1 — Busca por stdio

- O cliente inicia um processo local e negocia o protocolo MCP por `stdio`. A ferramenta `search_meetings` aceita `query` e `limit` opcional (1 a 12, padrão 8).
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

Um cliente do SDK inicia o processo por `stdio` e encontra as ferramentas somente leitura. Com PostgreSQL descartável, a busca deve retornar o trecho esperado e seu timestamp, ignorar reuniões privadas de outra pessoa e reuniões de outro workspace, e negar consultas subsequentes após revogação da sessão ou remoção do membro. A alteração de conteúdo inacessível deve preservar o resultado autorizado. Execute `pnpm verify` com o banco descartável configurado.

## Fatia 2 — Detalhes, decisões e tarefas

| Ferramenta | Entrada | Resultado |
| --- | --- | --- |
| `get_meeting` | `meetingId` | Título, tipo, estado, visibilidade, início, fim e duração da reunião, com o texto e a revisão do resumo mais recente, se houver. |
| `list_decisions` | `meetingId`, `limit` e `cursor` opcionais | Decisões confirmadas da versão mais recente do resumo, com IDs dos segmentos usados como evidência. |
| `list_action_items` | `meetingId`, `limit` e `cursor` opcionais | Tarefas confirmadas da versão mais recente do resumo, com responsável, prazo e IDs dos segmentos de evidência. Campos desconhecidos permanecem nulos. |

As três ferramentas consultam `GET /v1/meeting-knowledge` na API Pauta. A API aplica o escopo de leitura antes de carregar a projeção. A projeção omite notas e transcrições. Reuniões inacessíveis, inexistentes ou fora do workspace configurado geram a mesma resposta.

As listas usam a ordem crescente dos IDs e retornam até 10 itens por página, com limite mínimo de 1. Passe `nextCursor` como `cursor` para avançar. Use o ID e a revisão do resumo na resposta para detectar uma edição entre páginas e reiniciar a leitura. Reuniões sem resumo retornam uma lista vazia.

### Aceite

O cliente deve ler o resumo atual de uma reunião autorizada, paginar decisões e receber apenas decisões e tarefas confirmadas. Após a revogação de um compartilhamento, as mesmas chamadas devem falhar no mesmo processo. Uma reunião de outro workspace continua indisponível mesmo que a conta tenha acesso lá.
