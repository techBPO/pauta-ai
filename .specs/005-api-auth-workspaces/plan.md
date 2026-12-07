# Plano de execução — Spec 005 (API, auth e workspaces)

Divisão da [Spec 005](spec.md) em fatias verticais pequenas contra `main`, respeitando a regra de [`AGENTS.md`](../../AGENTS.md) de nunca alterar CI/verificação no mesmo PR de código de produto.

## Fatia 0 — Infraestrutura descartável e verificação com PostgreSQL (PR isolado de infra/CI)
- **Arquivos:** `infra/docker-compose.yml`, `scripts/verify.mjs`, `.github/workflows/ci.yml`.
- **Escopo:**
  - Adicionar `infra/docker-compose.yml` com PostgreSQL 17 (`pgvector/pgvector:pg17`) descartável para desenvolvimento e testes de integração.
  - Configurar o job `verify (ubuntu-latest)` em `.github/workflows/ci.yml` com service container PostgreSQL descartável (`DATABASE_URL` + `PAUTA_REQUIRE_DB_TESTS=1`).
  - Estender `scripts/verify.mjs` para executar os testes de integração de banco quando `packages/database` ou `apps/api` existirem, falhando explicitamente se `PAUTA_REQUIRE_DB_TESTS=1` estiver ativa sem banco acessível (sem skip silencioso no CI Linux), enquanto `verify (windows-latest)` executa a suíte TS unitária, Biome, typecheck e `cargo test` Windows (e integração de banco quando `DATABASE_URL` estiver configurada).
  - PR exclusivo de infra/verificação, sem código de produto.

## Fatia 1 — Contratos compartilhados, política RBAC e banco Prisma (`packages/shared` + `packages/database`)
- **Arquivos:** `packages/shared/src/workspace.ts`, `packages/shared/src/authz.ts`, `packages/shared/src/authz.test.ts`, `packages/shared/src/api.ts`, `packages/shared/src/index.ts`, `packages/database/package.json`, `packages/database/tsconfig.json`, `packages/database/prisma/schema.prisma`, `packages/database/prisma/migrations/**`, `packages/database/src/index.ts`, `packages/database/src/database.test.ts`.
- **Escopo:**
  - Definir tipos de workspace, RBAC, visibilidade, revisão otimista, erro padronizado (`404`/`403`/`409`/`410`) e paginação em `@pauta/shared`.
  - Implementar funções puras de autorização (`authz.ts`) cobrindo membership ativa, `viewer`, rebaixamento de dono e reuniões não-privadas órfãs + property tests `fast-check` provando **INV-07**.
  - Criar `@pauta/database` com schema Prisma (incluindo `AuthSession` com `familyId`/`rotatedAt`/`replacedBySessionId`, `Meeting.syncRevision`, `Note.revision`, `SummaryVersion.revision` e `DeletedMeetingTombstone`), migration inicial (`ON DELETE CASCADE` em todas as tabelas filhas de `Meeting` para **INV-11**) e teste de integração de migrations + cascata contra PostgreSQL descartável.

## Fatia 2 — API Fastify `/v1`: auth própria, workspaces e membros (`apps/api`)
- **Arquivos:** `apps/api/package.json`, `apps/api/tsconfig.json`, `apps/api/src/server.ts`, `apps/api/src/config.ts`, `apps/api/src/plugins/auth.ts`, `apps/api/src/plugins/logger.ts`, `apps/api/src/lib/password.ts`, `apps/api/src/lib/tokens.ts`, `apps/api/src/routes/health.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/routes/workspaces.ts`, `apps/api/src/routes/auth.test.ts`, `apps/api/src/routes/workspaces.test.ts`.
- **Escopo:**
  - Bootstrap do servidor Fastify com validação Zod, erros padronizados e redator de logs seguro (**INV-12**).
  - Fluxo completo de autenticação própria (`/v1/auth/register`, `/login`, `/refresh` com consumo atômico via `FOR UPDATE`, janela de resposta perdida e detecção de reuso por `familyId`, `/logout`, `/me`) com `scrypt` + `timingSafeEqual` e tokens assinados (sem qualquer ligação com o Codex).
  - Gestão de workspaces e membros (`/v1/workspaces`, `/v1/workspaces/:id/members`) com RBAC, lock transacional `SELECT ... FOR UPDATE` no workspace garantindo proteção concorrente ao último `owner` (**INV-16**), revogação de `MeetingShare` e purga em cascata (com tombstone sob `pg_advisory_xact_lock` por `meetingId`) de toda reunião do workspace que fique sem leitores autorizados (reuniões `private` do membro removido e reuniões `shared` órfãs sem destinatários restantes, inclusive quando sai o último destinatário), e `AuditLog`.
  - Testes de integração contra PostgreSQL descartável (incluindo testes concorrentes com `Promise.all` para refresh e último `owner`) + testes de não-vazamento em logs (**INV-12**).

## Fatia 3 — API Fastify `/v1`: reuniões, sincronização idempotente, compartilhamento e exclusão (`apps/api`)
- **Arquivos:** `apps/api/src/routes/meetings.ts`, `apps/api/src/routes/meetings.test.ts`, `apps/api/src/routes/meetings.property.test.ts`.
- **Escopo:**
  - Implementar `/v1/meetings` (`GET` paginado com filtro estrito de membership ativa, tenant e visibilidade no SQL), `/v1/meetings/:id` (`PUT` upsert idempotente com `baseRevision`/`409 stale_revision` e proteção `410 Gone` via `DeletedMeetingTombstone`, `GET`, `DELETE` cascata + tombstone **INV-11**), `/segments` (aditivo/idempotente por ID), `/notes` (`baseRevision`), `/summary` (upsert idempotente por `summaryVersionId` + `SummaryVersion.revision` + validação `@pauta/ai-engine` **INV-05**) e `/sharing` (`private | shared | workspace` + `baseRevision` + `sharedWithUserIds` validados no mesmo workspace).
  - Serializar todas as mutações por `meetingId` com `pg_advisory_xact_lock` na mesma transação do check de tombstone/escrita/exclusão.
  - Aplicar a política completa de autorização (membership ativa + `canDeleteMeeting => canReadMeeting` + `404` vs `403`) em **todas** as rotas.
  - Testes de integração + property tests (`fast-check`) provando: isolamento cross-tenant, ex-membro bloqueado com `404`, privacidade frente a `owner`/`admin` (**INV-07**), idempotência de sync e rejeição `409` de snapshot obsoleto (**INV-15**), corrida concorrente `Promise.all([PUT, DELETE])` sem ressurreição (**INV-11**) e zero transcrição/nota em logs (**INV-12**).

## Fatia 4 — Integração Desktop: conta Pauta, workspaces, fila de sync e compartilhamento (`apps/desktop`)
- **Arquivos:** `apps/desktop/src-tauri/src/secrets.rs`, `src/storage/mod.rs`, `src/sync/mod.rs`, `src/sync/client.rs`, `src/commands.rs`, `tests/sync.rs`, `apps/desktop/src/lib/backend.ts`, `src/components/SettingsDialog.tsx`, `src/components/Sidebar.tsx`, `src/components/MeetingDetailView.tsx`, `src/components/ShareDialog.tsx`, `src/App.tsx`, `src/App.test.tsx`.
- **Escopo:**
  - Migration SQLite v4 (`sync_queue` FIFO por `meeting_id` + metadados de workspace/visibilidade/`sync_revision`/`remote_readonly`) e slots dedicados da conta Pauta em `secrets.rs` (separados de Deepgram e Codex).
  - Cliente HTTP de sincronização idempotente com opt-in estrito (**INV-04**: zero rede quando desconectado), refresh serializado por mutex, limpeza de `upsert` pendente ao enfileirar `delete_meeting`, tratamento de `409`/`410` e purga local de reuniões `remote_readonly` revogadas ao reconectar.
  - UI para entrar/criar conta, criar/selecionar workspace, ver reuniões compartilhadas (somente leitura) e compartilhar reunião própria com membros do workspace.
  - Testes Rust contra servidor HTTP local de teste + testes Vitest na UI.

## Fatia 5 — Invariantes e evidências
- **Arquivos:** `docs/invariantes.md`, `.specs/005-api-auth-workspaces/evidencias.md`.
- **Escopo:** atualizar `docs/invariantes.md` com cobertura honesta de **INV-04**, **INV-07**, **INV-11** e **INV-12** (mantendo notas claras sobre o que fica para os marcos 006–008), registrar **INV-15** (idempotência e integridade de posse na sincronização) e **INV-16** (nenhum workspace ativo fica sem `owner`, inclusive sob concorrência) e consolidar evidências do `pnpm verify` completo.
