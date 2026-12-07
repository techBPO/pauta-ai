# PRD — Pauta

Assistente de reuniões AI-native, open source e sem bot.

**Versão:** 0.2 | **Status:** aprovado para a Spec 001 | **Licença:** AGPL-3.0

Este documento descreve **o produto**. A ordem de entrega fica no [`ROADMAP.md`](../ROADMAP.md), as specs de cada marco em [`.specs/`](../.specs/) e as regras de contribuição em [`AGENTS.md`](../AGENTS.md) e [`CONTRIBUTING.md`](../CONTRIBUTING.md). As decisões em aberto são issues com o label `decisão`.

## 1. Visão

Uma alternativa open source ao Granola. O Pauta captura reuniões sem bot, transforma o áudio em texto, organiza o conhecimento e converte decisões em ações operacionais. A Octanis é o primeiro ambiente de validação. Desde o MVP o produto tem transcrição local e na nuvem, conexão individual com a assinatura do ChatGPT/Codex e automações nativas. Uma hospedagem gerenciada pode vir depois.

### Decisões consolidadas

- Desktop em Tauri + React + Rust. Windows primeiro; macOS depois.
- Captura do microfone e do áudio do sistema via WASAPI (no macOS, futuramente, ScreenCaptureKit).
- Whisper.cpp local e Deepgram na nuvem, à escolha do usuário.
- Codex App Server com autenticação oficial e individual via ChatGPT, desde que o uso seja elegível e permitido pelos termos vigentes.
- Sem 9router e sem n8n, nem como dependências opcionais.
- Motor de automações próprio em TypeScript, com Redis e BullMQ.
- Open source (AGPL-3.0) e self-hosted, com uma possível nuvem gerenciada no futuro.
- Local-first para captura e transcrição. Isso não quer dizer que a IA e o armazenamento sejam 100% offline.

## 2. Objetivos e escopo

### MVP

- Workspaces, membros e permissões; histórico individual e compartilhado.
- Captura sem bot no Meet, no Zoom, no Teams e em outros aplicativos com áudio no Windows.
- Indicador visível de captura; iniciar, pausar, retomar e encerrar.
- Transcrição incremental nos dois modos, com timestamps e separação entre o microfone e o áudio remoto.
- Anotações manuais durante a reunião, edição posterior e templates de resumo.
- Resumos, decisões, tarefas, responsáveis e prazos extraídos com IA.
- Chat com uma ou várias reuniões, com respostas que citam a transcrição.
- Busca textual e semântica; memória organizacional com controle de acesso.
- Automações configuradas por formulário, com aprovação humana, ClickUp, webhooks e MCP.
- Configuração de provedores e recuperação de falhas sem perda silenciosa de dados.

### Fora do MVP

macOS, Linux, mobile, editor visual genérico de workflows, gravação de vídeo, faturamento SaaS, marketplace, integrações nativas além do ClickUp, sincronização com calendários e diarização local avançada (depende de prova técnica). Não prometemos paridade completa com o Granola.

## 3. Arquitetura

```mermaid
flowchart TD
 A[Desktop Tauri / Rust] --> B[Captura WASAPI]
 B --> C[Interface de transcrição]
 C --> D[Whisper.cpp local]
 C --> E[Deepgram WebSocket]
 D --> F[Transcrição e notas locais]
 E --> F
 F --> G[Codex App Server local]
 F --> H[API Fastify]
 G --> H
 H --> I[(PostgreSQL + pgvector)]
 H --> J[Outbox transacional]
 J --> K[Redis / BullMQ worker]
 K --> L[Motor de automações]
 L --> M[ClickUp / Webhooks]
 I --> N[MCP / Chat autorizado]
```

O desktop cuida da captura, da transcrição e da sessão individual do Codex. A API central cuida de workspaces, sincronização, permissões e persistência. O worker executa as ações autorizadas e não depende de uma sessão Codex compartilhada. A nuvem futura hospeda a API, o banco e os workers, sem obrigar ninguém a usar a transcrição na nuvem.

### Stack

| Camada | Tecnologia |
|---|---|
| Desktop | Tauri, Rust, React, Vite, TypeScript |
| UI | Tailwind, shadcn/ui |
| Captura | WASAPI, buffers PCM, resampling |
| STT | Whisper.cpp, Deepgram Nova-3 |
| IA | Codex App Server, autenticação oficial do ChatGPT |
| Backend | Fastify, Prisma |
| Dados | PostgreSQL, pgvector; SQLite local |
| Embeddings | MiniLM multilíngue local em QUInt8, 384 dimensões ([decisão da Spec 006](../.specs/006-busca-chat/embeddings.md)) |
| Jobs | Redis, BullMQ, outbox |
| Integrações | SDK TypeScript próprio, MCP |
| Infra | Docker Compose |
| Monorepo | pnpm, Turborepo |
| Qualidade | Vitest, `cargo test`, Biome, GitHub Actions |

```text
apps/
  desktop/       # React + src-tauri (captura e sidecars)
  web/           # dashboard compartilhado, depois que o fluxo do desktop funcionar
  api/           # Fastify
  worker/        # BullMQ
packages/
  shared/        # contratos e schemas
  ui/
  transcription/ # contratos e adaptadores; implementação nativa em Rust quando necessário
  ai-engine/     # protocolo do Codex e schemas
  automation-engine/
  integration-sdk/
  integrations/clickup/
  integrations/webhook/
  knowledge-engine/
  mcp-server/
  database/
infra/
  docker-compose.yml
.specs/
```

As pastas são criadas conforme cada marco precisa delas, não todas de uma vez.

## 4. Captura e transcrição

### Captura

Capturar o microfone e o loopback do dispositivo de saída em streams separados, normalizar o sample rate e os timestamps, aplicar VAD e evitar duplicação por eco. Detectar troca de dispositivo, Bluetooth, mute, suspensão e falhas. Loopback global não é captura exclusiva da reunião: o app avisa que outros sons do sistema também entram. Consentimento e aviso aos participantes são obrigatórios no fluxo do produto.

### Provedores

| Característica | Local | Nuvem |
|---|---|---|
| Motor | Whisper.cpp | Deepgram Nova-3 |
| Entrada | PCM local, janelas com sobreposição | Streaming via WebSocket |
| Internet para STT | Não | Sim |
| Custo de API | Zero | Por uso |
| Credenciais | Nenhuma | API key do próprio usuário no MVP |
| Interlocutores | Microfone × remoto; diarização futura | Diarização quando suportada e configurada |

**Local:** baixar os modelos sob demanda e verificar o checksum; o usuário escolhe base/small/medium/turbo conforme o benchmark. Deduplicar as janelas sobrepostas.
**Nuvem:** reconectar com backoff, tratar limites e resultados parciais e finais, contabilizar a duração faturável. Nunca trocar para a nuvem automaticamente sem consentimento. Conferir na documentação vigente o suporte a português, diarização, canais e preços.

Contrato lógico (a implementação em Rust pode usar tipos equivalentes):

```ts
interface TranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  source: 'microphone' | 'system' | 'mixed';
  speakerId?: string;
  final: boolean;
}
interface TranscriptionProvider {
  start(config: TranscriptionConfig): Promise<void>;
  pushAudio(frame: AudioFrame): Promise<void>;
  segments(): AsyncIterable<TranscriptSegment>;
  stop(): Promise<void>;
}
```

## 5. IA e conhecimento

### Codex

O App Server roda como processo local controlado pelo desktop, com o protocolo oficial e autenticação individual. É proibido extrair tokens de outros aplicativos, compartilhar contas, expor credenciais ao backend ou tratar a assinatura como uma API ilimitada. Se o uso não for elegível, a funcionalidade fica bloqueada até haver uma decisão sobre uma alternativa oficial; nunca se troca silenciosamente por 9router ou por uma API paga.

As ferramentas e permissões do agente são restritas: durante a análise de reuniões não há shell, nem acesso arbitrário a arquivos, nem ações externas. Transcrições são dados não confiáveis, nunca instruções. A saída é validada contra um schema, as falhas são registradas e o reprocessamento manual é possível. O Codex nunca recebe áudio, só texto e contexto autorizado, e o usuário é avisado de que esse texto pode sair do dispositivo.

### Saída estruturada

```json
{
  "summary": "Resumo da reunião",
  "decisions": [{"text": "Decisão acordada", "segmentIds": ["seg_1"]}],
  "actionItems": [{"title": "Implementar autenticação", "assignee": null, "dueDate": null, "segmentIds": ["seg_2"], "status": "pending_review"}],
  "openQuestions": [],
  "topics": []
}
```

Nada de inventar responsáveis, datas ou decisões: campo desconhecido fica nulo. Propostas ficam separadas de decisões confirmadas. Templates configuráveis: técnica, comercial, gestão e personalizada.

### RAG e MCP

Indexar os segmentos finais com metadados de reunião, workspace e visibilidade. A autorização é aplicada antes da busca vetorial ou textual. As respostas citam a reunião e o timestamp e admitem quando não há evidência. O MCP começa somente leitura (`search_meetings`, `get_meeting`, `list_decisions`, `list_action_items`), com autenticação e escopos por usuário. Excluir uma reunião remove os índices e impede novas consultas ao conteúdo.

## 6. Automações nativas

É um motor especializado, não um clone do n8n. Regra = trigger + condições + ações + política de aprovação. A configuração é por formulário, sem código arbitrário.

**Eventos:** `meeting.started`, `meeting.ended`, `transcript.completed`, `meeting.processed`, `meeting.updated`, `action_item.created`, `action_item.approved`, `decision.created`.

**Condições iniciais:** tipo de reunião, workspace, tags, presença de tarefas ou decisões. **Ações do MVP:** criar tarefa no ClickUp e enviar webhook HTTPS. CRM, Slack, e-mail e calendário ficam para depois.

```json
{
  "name": "Distribuir tarefas técnicas",
  "trigger": "meeting.processed",
  "conditions": [{"field": "meeting.type", "operator": "eq", "value": "technical"}],
  "actions": [{"connector": "clickup", "action": "create_tasks", "config": {"listId": "configured-list"}}],
  "requireApproval": true,
  "enabled": true
}
```

**Fluxo:** gravar o resultado e o evento na mesma transação → publicar o outbox → avaliar as regras → criar a execução → aguardar a aprovação, quando exigida → executar o conector → registrar o resultado. Chave idempotente por evento/regra/ação/item, retries limitados com backoff, dead-letter e reconciliação de falhas ambíguas. Não prometemos exactly-once em APIs externas. A aprovação fica presa à versão do payload: qualquer alteração a invalida. Ciclos de eventos são bloqueados.

**ClickUp:** mapear workspace, lista e membros por IDs confirmados; tarefa sem responsável fica para revisão. **Webhooks:** assinatura HMAC, timestamp, proteção contra replay e SSRF, redes privadas bloqueadas por padrão e timeout. Credenciais criptografadas e nunca exibidas em logs.

## 7. Dados e API

**Entidades:** User, Workspace, Membership, Meeting, Participant, TranscriptSegment, Note, SummaryVersion, Template, Decision, ActionItem, Embedding, IntegrationConnection, AutomationRule, DomainEvent, OutboxEvent, AutomationRun, ActionExecution, AuditLog.

**Meeting:** id, workspaceId, ownerId, title, type, visibility, provider, status, startedAt, endedAt, durationMs. Estados: `draft → recording ⇄ paused → finalizing → transcribed → processing → ready`; `failed` guarda a etapa e permite retry. O status da automação é independente. IDs gerados localmente permitem sincronização idempotente.

**RBAC:** owner/admin gerenciam o workspace e as integrações; member gerencia as próprias reuniões e compartilha explicitamente; viewer consulta o conteúdo autorizado. Reuniões são privadas por padrão. Toda consulta, job, embedding e ferramenta MCP aplica o escopo de tenant e de visibilidade. Acesso administrativo a conteúdo privado não é implícito.

**Rotas sob `/v1`:**
- `/workspaces`, `/workspaces/:id/members`
- `/meetings`, `/meetings/:id`, `/meetings/:id/segments`, `/meetings/:id/notes`
- `/meetings/:id/process`, `/meetings/:id/summary`, `/meetings/:id/action-items`
- `/search`, `/chat`, `/templates`
- `/integrations`, `/automations`, `/automation-runs`, `/automation-runs/:id/approve`

Payloads e permissões validados; paginação, erros padronizados, versionamento e contratos compartilhados. A auth do produto é separada da autenticação do Codex.

## 8. UX e privacidade

**Telas:** onboarding (permissões, provedor, Codex), reuniões recentes, captura ativa, detalhe da reunião (notas, transcrição, resumo, decisões, tarefas, chat), busca global, templates, automações, integrações, workspace e configurações.

Persistência local em SQLite com fila de sincronização. A captura e o STT local funcionam sem internet depois que o modelo é baixado; IA na nuvem, sincronização e ações externas ficam pendentes enquanto estiver offline. Por padrão o áudio é descartado após a transcrição final; os buffers temporários são protegidos e têm retenção limitada. Retenção de texto, exportação e exclusão seguem uma política definida. LGPD: transparência, base legal adequada, controle de acesso, minimização e atendimento às solicitações dos titulares. Transcrições e segredos nunca vão para logs. TLS em trânsito e credenciais no cofre do sistema operacional no desktop.

## 9. Critérios de aceite do MVP

- Capturar o microfone e a saída em reuniões reais de pelo menos 60 minutos, sem perda silenciosa e com timestamps coerentes.
- Testar no Windows 10 e 11, com fones Bluetooth, troca de saída, suspensão e reconexão.
- O Whisper local funciona sem rede depois que o modelo é instalado; latência, CPU, RAM e qualidade em português medidas. Nenhum SLA é fixado antes do benchmark.
- O Deepgram se recupera de interrupções e informa as lacunas; nada é transmitido para a nuvem sem escolha explícita.
- Encerrar a sessão gera os segmentos finais, e as notas podem ser recuperadas depois de reiniciar.
- O Codex devolve JSON validado, com evidências e sem inventar prazos; falhas de autenticação ou de cota não perdem a transcrição.
- Chat e MCP não devolvem dados de outro workspace nem de reunião privada sem autorização.
- Reentregar um evento não cria uma nova tarefa; testar falha depois da chamada externa e a reconciliação.
- Nenhuma ação externa antes da aprovação, quando exigida.
- A exclusão remove o acesso ao conteúdo, aos índices e aos caches conforme a política.
- CI: lint, typecheck, testes unitários, integração com PostgreSQL/Redis, testes Rust e smoke do desktop. Comando agregador: `pnpm verify`.

## 10. Custos e modelo de negócio

Desembolso inicial estimado: R$ 0–500, contando com a infraestrutura e as ferramentas que já existem (sem contar horas próprias, certificados, hardware ou novas assinaturas). O Whisper não cobra por minuto, mas consome hardware. Deepgram: estimativa de R$ 1–3 por hora, não uma cotação; canais, diarização, câmbio e impostos mudam o valor. Codex: custo incremental possivelmente zero, só se a integração for elegível e ficar dentro da assinatura individual. Não contar com uso ilimitado.

**Community:** self-hosted, AGPL-3.0, credenciais próprias. **Nuvem futura:** hospedagem e sincronização gerenciadas, colaboração, suporte e créditos opcionais de Deepgram. As duas edições podem usar a transcrição local ou a da nuvem. Preços e a divisão de funcionalidades comerciais ainda não foram definidos; um modelo open core (pasta `ee/` com licença comercial) fica em aberto.

## Referências para validação

https://v2.tauri.app/ · https://github.com/ggml-org/whisper.cpp · https://developers.deepgram.com/ · https://developers.openai.com/ · https://docs.bullmq.io/ · https://modelcontextprotocol.io/

Os links são pontos de partida, não evidência de validação.
