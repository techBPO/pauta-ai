# Spec 007 — Automações

Uma regra cadastrada por formulário reage ao processamento de uma reunião, prepara uma ação para revisão e, após aprovação, cria uma tarefa no ClickUp ou envia um webhook HTTPS. O histórico registra a execução e seu resultado.

| Fatia | Entrega | Fronteira |
|---|---|---|
| 1 | Registrar `meeting.processed` junto de cada nova revisão de resumo | Schema e migração em `packages/database/prisma/` e sincronização de resumos em `apps/api/` |
| 2 | Publicar eventos no Redis/BullMQ, avaliar regras, expor revisão e acompanhar a execução | Persistência de regras e execuções, API de automações e `apps/worker/` |
| 3 | Configurar regras e integrações, aprovar ações e consultar o histórico | Desktop, contratos compartilhados e conectores de ClickUp e webhook |

## Eventos e aprovação

- A primeira fatia registra somente identidade, tipo, horário e referência à versão e à revisão do resumo. A versão determina a reunião e o workspace. Reenvio idêntico mantém o mesmo evento. A exclusão da reunião remove os eventos por cascata. Resumos históricos passam a emitir eventos quando recebem uma nova revisão.
- O worker usa a chave de evento, regra, ação e item para deduplicar execuções. Falhas transitórias recebem retries limitados com backoff. Falhas esgotadas vão para a fila de falhas. Timeout com efeito externo incerto exige reconciliação antes de reenviar quando o conector não consegue garantir idempotência.
- `owner` e `admin` gerenciam regras e conexões do workspace. A aprovação valida a visibilidade da reunião e fica vinculada à versão do payload. O worker revalida regra, acesso e revisão antes da ação. Um resultado do conector nunca dispara novamente sua regra de origem.
- ClickUp usa lista e membro confirmados por IDs. Tarefa sem responsável fica em revisão. Webhooks usam assinatura HMAC e timestamp, bloqueiam redes privadas por padrão e têm timeout e proteção contra replay. Credenciais ficam criptografadas e os logs contêm só metadados operacionais.

## Aceite

Com uma reunião sintética, uma regra prepara uma ação. Reenvios concorrentes, reinício do worker e retries preservam a identidade da execução. Sem aprovação válida, com acesso revogado ou após edição da revisão aprovada, o destino recebe zero chamadas. Após uma aprovação válida, um conector simulado recebe a ação esperada e o histórico mostra o resultado. Usar PostgreSQL e Redis descartáveis nos testes.

## Fatia 2

- `POST /v1/automations` cria uma regra. `GET /v1/automations?workspaceId=…` lista e `PUT /v1/automations/:id?workspaceId=…` atualiza por `baseRevision`. A regra declara uma ação, um tipo opcional de reunião e filtros opcionais por decisão ou tarefa confirmada.
- `GET /v1/automation-runs?workspaceId=…` lista as execuções das reuniões que o solicitante pode ler. `POST /v1/automation-runs/:id/approve` aceita a aprovação da pessoa proprietária da reunião com permissão de escrita. Mudança de regra, desativação ou nova revisão de resumo invalida a execução anterior. Ativar regras afeta eventos futuros.
- A fila carrega somente o ID do evento. A criação das execuções e o registro de processamento são atômicos no PostgreSQL. O publicador volta a oferecer eventos sem processamento após cinco minutos. O BullMQ mantém na fila de falhas os jobs que esgotam cinco tentativas. A aprovação é persistida, e o envio por conectores começa na Fatia 3, quando a configuração do destino deve integrar a revisão aprovada.
- Em desenvolvimento, `docker compose -f infra/docker-compose.yml up -d redis` inicia o Redis 7. Execute `pnpm --filter @pauta/worker start` com `DATABASE_URL` e `PAUTA_REDIS_URL` configuradas. O teste com a fila real usa `PAUTA_TEST_REDIS_URL` apontando para Redis descartável em loopback ao rodar a integração da API.

## Fatia 3 — Entrega de webhooks

- Configure a mesma `PAUTA_WEBHOOK_KEY` de 32 bytes em base64url na API e no worker. `POST /v1/automations` e `PUT /v1/automations/:id` aceitam `webhook: { url, signingSecret }` em regras do tipo `webhook`. A atualização omissa preserva o destino e `webhook: null` o remove. URL e segredo são criptografados com AES-256-GCM. Respostas exibem a origem HTTPS, sem caminho nem credenciais.
- O destino aceita somente HTTPS na porta padrão e resolução para endereços públicos. O worker fixa o IP validado durante a conexão, verifica o certificado para o hostname e recusa redirecionamentos. Uma edição do destino ou do resumo exige nova execução e aprovação.
- O JSON contém `id`, `type`, `meetingId`, `summaryVersionId` e `summaryRevision`. O destinatário verifica `x-pauta-signature` como `sha256=` seguido do HMAC-SHA256 em hex de `timestamp.id.corpo` sobre os bytes recebidos. Use `x-pauta-timestamp` em segundos Unix, compare a assinatura em tempo constante, aceite timestamps dentro de cinco minutos e deduplique por `x-pauta-delivery-id`.
- Erros transitórios de DNS recebem até três tentativas, sempre antes de iniciar o POST. Se o envio pode ter chegado ao destino e o resultado é incerto, o histórico indica `uncertain` para reconciliação, sem reenvio automático. A listagem de execuções expõe o estado da entrega e o código HTTP quando disponível.

Referências de endereçamento público para a validação do destino. [IANA IPv4](https://www.iana.org/assignments/iana-ipv4-special-registry), [IANA IPv6](https://www.iana.org/assignments/iana-ipv6-special-registry).

## Fatia 3 — Entrega de tarefas ClickUp

- Configure a mesma `PAUTA_CLICKUP_KEY` de 32 bytes em base64url na API e no worker. Antes de ativar regras ClickUp, atualize os workers que consomem a fila de automações. `POST /v1/automations` e `PUT /v1/automations/:id` aceitam `clickup: { workspaceId, listId, accessToken }` nas regras do tipo `clickup`. Forneça um token OAuth ClickUp já emitido com acesso ao destino. A atualização omissa preserva a configuração e `clickup: null` a remove. O token fica criptografado e as respostas mostram os IDs do workspace e da lista. [Autenticação do ClickUp](https://developer.clickup.com/docs/authentication)
- A aprovação exige `{ clickupAssigneeId }` com o ID explícito do responsável. A execução fica pendente até receber esse ID. Antes de criar a tarefa, o worker revalida a aprovação, confirma que o Space da lista pertence ao workspace informado e verifica o membro na lista. O conector usa apenas o hostname oficial da API. [Get List](https://developer.clickup.com/reference/getlist), [Get Spaces](https://developer.clickup.com/reference/getspaces), [Get List Members](https://developer.clickup.com/reference/getlistmembers)
- O POST envia o título confirmado, o responsável selecionado e uma referência à execução para conciliação. As datas e evidências permanecem no Pauta. O histórico apresenta `delivery.externalTaskId` quando o ClickUp confirma a criação. Erros temporários da consulta recebem até três tentativas. Resultado incerto após o POST fica para reconciliação manual. [Create Task](https://developer.clickup.com/reference/createtask), [Rate Limits](https://developer.clickup.com/docs/rate-limits)

## Fatia 3 — Painel no desktop

- Abra **Automações** para consultar as execuções e os resultados de entrega das reuniões visíveis no workspace ativo. Use **Atualizar** para acompanhar envios na fila e **Carregar mais** para ver execuções anteriores.
- Proprietários e administradores do workspace gerenciam regras na seção **Regras**. O formulário permite manter, substituir ou remover a configuração existente. A edição exibe a origem do webhook ou os IDs do ClickUp. Para configurar ClickUp, informe um token OAuth já emitido com acesso à lista.
- O proprietário da reunião com permissão de escrita usa **Revisar** para conferir o destino e a revisão atual. `GET /v1/automation-runs/:id/review?workspaceId=…` inclui o título da tarefa confirmada para o ClickUp. Para aprovar o envio ao ClickUp, informe o ID do responsável. A API verifica a revisão e o acesso novamente na aprovação.
