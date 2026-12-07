# Evidências da Spec 005 — API, auth e workspaces

Consolidação das entregas automatizadas da [Spec 005](spec.md) e roteiro de validação local com PostgreSQL descartável + `@pauta/api` + aplicativo desktop no Windows.

## 1. Fatias entregues na `main`

| Fatia | PR | Commit (`main`) | O que entregou |
|---|---|---|---|
| Spec + Plano | #33 | `4bc53d4` | `.specs/005-api-auth-workspaces/spec.md` e `.specs/005-api-auth-workspaces/plan.md` |
| Fatia 0 — Infra/CI PostgreSQL descartável | #34 | `39b03cc` | `infra/docker-compose.yml` (`pgvector/pgvector:pg17` em loopback `127.0.0.1`), service container PostgreSQL no job `verify (ubuntu-latest)` com `PAUTA_REQUIRE_DB_TESTS=1` (zero skip silencioso) e gancho de integração de banco em `scripts/verify.mjs` com 16 testes unitários em `scripts/db-verify.test.mjs` |
| Fatia 1 — Contratos RBAC e `@pauta/database` | #35 | `c04b8c5` | Tipos de workspace, RBAC, visibilidade, erro padronizado e paginação em `@pauta/shared`; funções puras de autorização (`authz.ts`) com property tests `fast-check` para **INV-07** (`authz.test.ts`); pacote `@pauta/database` com Prisma 7 + `@prisma/adapter-pg`, schema completo (`User`, `AuthSession` com `familyId`/`rotatedAt`/`replacedBySessionId`, `Workspace`, `Membership`, `Meeting` com `syncRevision`, `MeetingShare`, `DeletedMeetingTombstone`, `TranscriptSegment`, `CaptureGap`, `Note`, `SummaryVersion`, `Decision`, `ActionItem`, `AuditLog`), migrations SQL com `ON DELETE CASCADE`, constraints `INV-02`/`INV-06` e FK composta `(summary_version_id, meeting_id)`, exclusão mútua de geração do Prisma Client (`withKernelMutex` + `fast-check` em `database.test.ts`) e testes de integração contra PostgreSQL real (`database.integration.test.ts`) |
| Fatia 2 — API Fastify `/v1`: auth própria e workspaces | #36 | `d5d00e4` | Servidor Fastify (`apps/api`) com validação Zod, cabeçalhos de segurança (`nosniff`, `DENY`, `no-store`), `bodyLimit` explícito e redator estruturado (`plugins/logger.ts`, **INV-12**); autenticação própria separada do Codex (`/v1/auth/register`, `/login`, `/refresh` atômico com `SELECT ... FOR UPDATE`, janela de 15s e revogação de família em reuso, `/logout`, `/me`) com `scrypt` + `timingSafeEqual` e tokens `HMAC-SHA256` (`lib/security.test.ts`); gestão de workspaces e membros (`/v1/workspaces/**`) com lock `FOR NO KEY UPDATE` garantindo proteção concorrente ao último `owner` (**INV-16**), revogação de `MeetingShare` e purga em cascata com tombstone de reuniões sem leitores, além de `AuditLog` e testes de integração concorrentes (`api.integration.test.ts`) |
| Fatia 3 — API Fastify `/v1/meetings/**` | #37 | `020cbc4` | Todas as 8 rotas de reuniões (`/v1/meetings`, `PUT/GET/DELETE /v1/meetings/:id`, `/segments`, `/notes`, `/summary`, `/sharing`), hierarquia estrita de locks (`workspaces FOR NO KEY UPDATE` / `FOR SHARE` → `pg_advisory_xact_lock(meetingId)` ordenado → linhas) eliminando deadlocks `40P01` e corridas residuais de `MeetingShare`; `evaluateTombstoneAccess` impedindo vazamento `410` cross-tenant/não-autor; validação `@pauta/ai-engine` (**INV-05**), concorrência otimista (`baseRevision`/`409`), idempotência por ID (**INV-15**), limites `Int32` e `P2002 → 409`; property tests `fast-check` (`meetings-sync.test.ts`) e 6 suítes de integração contra PostgreSQL 17 (`meetings.integration.test.ts`) |
| Fatia 4 — Integração Desktop | #38 | `764a589` | Migration SQLite v4 (`PRAGMA user_version = 4`, metadados de sync/workspace/visibilidade/`remote_readonly`/`sync_conflict`, `sync_queue` FIFO por `meeting_id`, limpeza atômica de `upsert_meeting` pendente ao excluir e troca de workspace + purga na mesma transação); slot isolado `Pauta/account_session` no cofre do Windows com zeroing volátil (`secrets.rs`, separado de Deepgram e Codex); cliente HTTP (`src/sync/client.rs`) estritamente opt-in (**INV-04**: zero HTTP sem sessão + workspace ativo), refresh single-flight via `Mutex<()>`, divisão real de lotes respeitando 256 KiB em JSON serializado (rejeitando item individual > 256 KiB com `payload_too_large` antes de qualquer `PUT`), proteção contra paginação incompleta/cíclica/cursor vazio antes da purga, tratamento de `409`/`410` e erros estáticos em pt-BR; UI em `SettingsDialog`, `Sidebar`, `MeetingDetailView`, `ShareDialog` e `App.tsx` com reidratação incondicional no `finally`; 13 testes Rust (`tests/sync.rs`, incluindo `proptest`) e 24 testes Vitest (`App.test.tsx`) |

## 2. Verificação automatizada (`pnpm verify`)

Comando único na raiz do repositório:

```bash
pnpm verify
```

Resultado consolidado na `main` (`764a589`) e nos 3 jobs do GitHub Actions (`verify (ubuntu-latest)`, `verify (windows-latest)` e `desktop-smoke`):
- **Biome:** 98 arquivos verificados, 0 erros, 0 avisos.
- **Typecheck (`turbo run typecheck`):** 6/6 pacotes (`@pauta/shared`, `@pauta/transcription`, `@pauta/ai-engine`, `@pauta/database`, `@pauta/api`, `@pauta/desktop`).
- **Vitest (unitário — raiz e Turborepo):** 14 suítes, 94 testes passando:
  - `scripts/db-verify.test.mjs`: 16
  - `scripts/cargo-targets.test.mjs`: 4
  - `@pauta/shared`: 15 (`authz.test.ts`: 4 com `fast-check` para **INV-07**; `logger.test.ts`: 4; `state-machine.test.ts`: 5; `id.test.ts`: 2)
  - `@pauta/transcription`: 15 (`deepgram.test.ts`: 7; `dedup.test.ts`: 5; `timestamps.test.ts`: 3)
  - `@pauta/ai-engine`: 5 (`validator.test.ts` com `fast-check` para **INV-05**)
  - `@pauta/database` (unit): 6 (`database.test.ts` com `fast-check` em `withKernelMutex`)
  - `@pauta/api` (unit): 9 (`meetings-sync.test.ts`: 5 com `fast-check` para **INV-06**, **INV-07/INV-11** e **INV-15**; `security.test.ts`: 4 com `fast-check` para tokens)
  - `@pauta/desktop`: 24 (`App.test.tsx`, incluindo 3 cenários ponta a ponta/regressão da Spec 005: login/workspace/sync/readonly/share, zero rede sem workspace no startup + limpeza de senha + `ownerId === currentUserId`, e reidratação da UI após erro em troca de workspace/logout)
- **Integração PostgreSQL 17 (`verify (ubuntu-latest)` com `pgvector/pgvector:pg17` + `PAUTA_REQUIRE_DB_TESTS=1`):** 3 suítes, 11 testes passando:
  - `packages/database/src/database.integration.test.ts`: 2 testes (exclusão em cascata **INV-11** + tombstone mínima; FK composta, **INV-06**, **INV-02** e UUID nativo)
  - `apps/api/src/routes/api.integration.test.ts`: 3 testes (cadastro/login/logout/**INV-12**; rotação atômica de refresh + janela de 15s + revogação de família; workspaces/RBAC/proteção concorrente do último `owner` **INV-16**/purga de reuniões sem leitores)
  - `apps/api/src/routes/meetings.integration.test.ts`: 6 testes (isolamento **INV-07** + paginação; idempotência **INV-15** + `409` + **INV-05** + **INV-12**; cascata **INV-11** + `410` + corrida `PUT` vs `DELETE`; `410` restrito ao autor ativo vs `404`; matriz RBAC completa + colisões `P2002` + `sharing 409` + limites `Int32`; ausência de deadlock `40P01` na corrida membro+sharing+delete)
- **Cargo test (`apps/desktop/src-tauri`):** 151 testes passando no Windows e 1 ignorado (microfone físico; 152 no total), incluindo 13 testes em `tests/sync.rs` (servidor HTTP loopback descartável, **INV-04** zero rede, fila FIFO e exclusão atômica, `409`/`410`, refresh single-flight, paginação incompleta cíclica e cursor vazio, limite real de 256 KiB em JSON com caracteres de controle, rejeição `payload_too_large` antes de `PUT`, atomicidade de `apply_workspace_change_and_purge`, **INV-12** zero vazamento em logs e `proptest` de particionamento de lotes) e 16 testes em `tests/storage.rs` (migration v4).
- **Cargo clippy (`--all-targets -- -D warnings`) e `cargo fmt --check`:** 0 erros, 0 avisos no CI.

## 3. Invariantes atualizadas

Atualizado em [`docs/invariantes.md`](../../docs/invariantes.md):
- **INV-04** (`aberta`, parcial desktop 002 + STT 003 + Codex 004 + Sync 005): acrescentada cobertura de sincronização opt-in na conta Pauta com zero chamadas HTTP quando desconectado ou sem workspace ativo (`tests/sync.rs` e `App.test.tsx`); mantida `aberta` até existir property test dedicado de autorização de envio à nuvem e cobertura dos fluxos remotos nos marcos 006–008.
- **INV-07** (`aberta`, parcial API REST + RBAC + desktop — Spec 005): coberta por property tests `fast-check` (`packages/shared/src/authz.test.ts` e `apps/api/src/lib/meetings-sync.test.ts`), integração contra PostgreSQL real (`api.integration.test.ts` e `meetings.integration.test.ts`) e purga local de cópias revogadas no desktop (`tests/sync.rs` e `App.test.tsx`); mantida `aberta` até cobrir buscas vetoriais/chat (marco 006) e servidor MCP (marco 008).
- **INV-11** (`aberta`, parcial desktop 002 + 004 + API/PostgreSQL/sync 005): acrescentada cobertura de `ON DELETE CASCADE` no PostgreSQL, `DeletedMeetingTombstone(meetingId, deletedAt)` mínima, serialização `pg_advisory_xact_lock` contra corrida `PUT` vs `DELETE`, limpeza atômica de `upsert_meeting` pendente e purga local de `remote_readonly`; mantida `aberta` até cobrir índices vetoriais e caches de busca/chat no marco 006.
- **INV-12** (`aberta`, parcial desktop 002–005 + API 005): acrescentada cobertura do redator estruturado da API (`plugins/logger.ts`), hashes SHA-256 de refresh tokens (`security.test.ts`), verificação de stdout na API (`api.integration.test.ts` e `meetings.integration.test.ts`) e logs/cofre isolado da conta Pauta no desktop (`secrets.rs`, `tests/sync.rs`); mantida `aberta` até cobrir worker e automações no marco 007.
- **INV-15** (`aberta`, nova — Spec 005): revisão otimista (`baseRevision`/`409`) e retry idempotente cobertos por `fast-check` (`meetings-sync.test.ts`), política de escrita por dono/workspace em `authz.test.ts` e integração PostgreSQL/desktop (`meetings.integration.test.ts`, `tests/sync.rs`) validando retries de `PUT` e bloqueio de transferência entre usuários/workspaces; mantida `aberta` até existir property test dedicado cobrindo a imutabilidade de `(ownerId, workspaceId)` sob sequências arbitrárias de sincronização.
- **INV-16** (`aberta`, nova — Spec 005): proteção concorrente ao último `owner` de cada workspace ativo coberta por lock transacional `FOR NO KEY UPDATE` (`workspaces.ts`) e teste concorrente `Promise.all` contra PostgreSQL real (`api.integration.test.ts`); mantida `aberta` até existir property test dedicado sobre sequências arbitrárias de mutações de membros.

## 4. Validação manual local ponta a ponta (Windows + Docker)

Para exercitar o fluxo completo entre desktop e `@pauta/api` contra o PostgreSQL descartável local:

1. Subir o banco descartável:
   ```bash
   docker compose -f infra/docker-compose.yml up -d
   ```
2. Aplicar as migrations no banco descartável e subir a API local (execução direta de `.ts` requer Node `>= 22.18`; em Node `22.6`–`22.17`, acrescente `--experimental-strip-types` antes de `apps/api/src/index.ts`):
   ```bash
   DATABASE_URL="postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_dev" pnpm --filter @pauta/database db:migrate:test
   DATABASE_URL="postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_dev" PAUTA_AUTH_SECRET="dev-secret-local-com-mais-de-32-bytes-0001" node apps/api/src/index.ts
   ```
3. Iniciar o desktop em modo dev:
   - Terminal 1: `pnpm --filter @pauta/desktop dev`
   - Terminal 2: `cargo run --manifest-path apps/desktop/src-tauri/Cargo.toml`
4. Validar o fluxo completo na interface:
   - Confirmar que sem conta conectada o aplicativo grava, transcreve e exibe reuniões localmente com zero chamadas à API (**INV-04**).
   - Em **Ajustes → Conta e Workspace**, informar `http://127.0.0.1:3333` (porta padrão de `PAUTA_API_PORT`), criar uma conta, criar um workspace e clicar em **Sincronizar agora**.
   - Confirmar a credencial isolada no **Gerenciador de Credenciais do Windows** em `Pauta/account_session` (sem interferir em Deepgram ou Codex).
   - Abrir uma reunião sincronizada, clicar em **Compartilhar**, alternar entre `Privada`, `Compartilhada` e `Workspace` e confirmar a leitura em modo somente leitura com uma segunda conta membro do mesmo workspace.
   - Selecionar **Nenhum workspace selecionado (modo local)** ou sair da conta e confirmar que reuniões `remote_readonly` de outros membros somem imediatamente da lista enquanto reuniões próprias locais permanecem intactas.
