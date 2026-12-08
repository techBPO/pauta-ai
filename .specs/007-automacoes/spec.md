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
