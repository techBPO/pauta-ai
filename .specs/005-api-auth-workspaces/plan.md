# Plano de execução — Spec 005 (API, auth e workspaces)

Divisão da [Spec 005](spec.md) em fatias verticais pequenas contra `main`, respeitando a regra de [`AGENTS.md`](../../AGENTS.md) de nunca alterar CI/verificação no mesmo PR de código de produto.

## Fatia 0 — Infraestrutura descartável e verificação com PostgreSQL (PR isolado de infra/CI)
- **Arquivos:** `infra/docker-compose.yml`, `scripts/verify.mjs`, `.github/workflows/ci.yml`.
- **Escopo:**
  - Adicionar `infra/docker-compose.yml` com PostgreSQL 17 (`pgvector/pgvector:pg17`) descartável para desenvolvimento e testes de integração.
  - Estender `scripts/verify.mjs` e `.github/workflows/ci.yml` (service container `postgres` no job `verify` em `ubuntu-latest`, e execução condicionada à presença de `packages/database` / `apps/api`) sem quebrar o job `windows-latest` quando Docker Linux não está disponível.
  - PR exclusivo de infra/verificação, sem código de produto.

## Fatia 1 — Contratos compartilhados, política RBAC e banco Prisma (`packages/shared` + `packages/database`)
- **Arquivos:** `packages/shared/src/workspace.ts`, `packages/shared/src/authz.ts`, `packages/shared/src/authz.test.ts`, `packages/shared/src/api.ts`, `packages/shared/src/index.ts`, `packages/database/package.json`, `packages/database/tsconfig.json`, `packages/database/prisma/schema.prisma`, `packages/database/prisma/migrations/**`, `packages/database/src/index.ts`, `packages/database/src/database.test.ts`.
- **Escopo:**
  - Definir tipos de workspace, RBAC, visibilidade, erro padronizado e paginação em `@pauta/shared`.
  - Implementar funções puras de autorização (`authz.ts`) + property tests `fast-check` provando **INV-07** (tenant + visibilidade + não-acesso implícito de `owner`/`admin` a reuniões privadas).
  - Criar `@pauta/database` com schema Prisma, migration inicial (`ON DELETE CASCADE` em todas as tabelas filhas de `Meeting` para **INV-11**) e teste de integração de migrations + cascata contra PostgreSQL descartável.

## Fatia 2 — API Fastify `/v1`: auth própria, workspaces e membros (`apps/api`)
- **Arquivos:** `apps/api/package.json`, `apps/api/tsconfig.json`, `apps/api/src/server.ts`, `apps/api/src/config.ts`, `apps/api/src/plugins/auth.ts`, `apps/api/src/plugins/logger.ts`, `apps/api/src/lib/password.ts`, `apps/api/src/lib/tokens.ts`, `apps/api/src/routes/health.ts`, `apps/api/src/routes/auth.ts`, `apps/api/src/routes/workspaces.ts`, `apps/api/src/routes/auth.test.ts`, `apps/api/src/routes/workspaces.test.ts`.
- **Escopo:**
  - Bootstrap do servidor Fastify com validação Zod, erros padronizados e redator de logs seguro (**INV-12**).
  - Fluxo completo de autenticação própria (`/v1/auth/register`, `/login`, `/refresh` rotativo com detecção de reuso por `familyId`, `/logout`, `/me`) com `scrypt` + `timingSafeEqual` e tokens assinados (sem qualquer ligação com o Codex).
  - Gestão de workspaces e membros (`/v1/workspaces`, `/v1/workspaces/:id/members`) com RBAC, proteção ao último `owner`, `AuditLog` e revogação de `MeetingShare` ao remover membro.
  - Testes de integração contra PostgreSQL descartável + testes de não-vazamento em logs (**INV-12**).

## Fatia 3 — API Fastify `/v1`: reuniões, sincronização idempotente, compartilhamento e exclusão (`apps/api`)
- **Arquivos:** `apps/api/src/routes/meetings.ts`, `apps/api/src/routes/meetings.test.ts`, `apps/api/src/routes/meetings.property.test.ts`.
- **Escopo:**
  - Implementar `/v1/meetings` (`GET` paginado com filtro estrito de tenant e visibilidade no SQL), `/v1/meetings/:id` (`PUT` upsert idempotente, `GET`, `DELETE` cascata **INV-11**), `/segments`, `/notes`, `/summary` (validado via `@pauta/ai-engine` — **INV-05**) e `/sharing` (`private | shared | workspace` + `sharedWithUserIds` validados no mesmo workspace).
  - Testes de integração + property tests (`fast-check`) provando: isolamento cross-tenant e privacidade frente a `owner`/`admin` (**INV-07**), idempotência de sync sem duplicação nem sequestro de propriedade, exclusão definitiva (**INV-11**) e zero transcrição/nota em logs (**INV-12**).

## Fatia 4 — Integração Desktop: conta Pauta, workspaces, fila de sync e compartilhamento (`apps/desktop`)
- **Arquivos:** `apps/desktop/src-tauri/src/secrets.rs`, `src/storage/mod.rs`, `src/sync/mod.rs`, `src/sync/client.rs`, `src/commands.rs`, `tests/sync.rs`, `apps/desktop/src/lib/backend.ts`, `src/components/SettingsDialog.tsx`, `src/components/Sidebar.tsx`, `src/components/MeetingDetailView.tsx`, `src/components/ShareDialog.tsx`, `src/App.tsx`, `src/App.test.tsx`.
- **Escopo:**
  - Migration SQLite v4 (`sync_queue` + metadados de workspace/visibilidade/sync) e slots dedicados da conta Pauta em `secrets.rs` (separados de Deepgram e Codex).
  - Cliente HTTP de sincronização idempotente com opt-in estrito (**INV-04**: zero rede quando desconectado), retry seguro offline→online e refresh automático de sessão.
  - UI para entrar/criar conta, criar/selecionar workspace, ver reuniões compartilhadas (somente leitura) e compartilhar reunião própria com membros do workspace.
  - Testes Rust contra servidor HTTP local de teste + testes Vitest na UI.

## Fatia 5 — Invariantes e evidências
- **Arquivos:** `docs/invariantes.md`, `.specs/005-api-auth-workspaces/evidencias.md`.
- **Escopo:** atualizar `docs/invariantes.md` com cobertura honesta de **INV-04**, **INV-07**, **INV-11** e **INV-12** (mantendo notas claras sobre o que fica para os marcos 006–008), registrar nova invariante de idempotência de sincronização (**INV-15**) e consolidar evidências do `pnpm verify` completo.
