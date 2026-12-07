# Spec 005: API, auth e workspaces

**GOAL:** criar o backend central do Pauta (`apps/api` em Fastify + `packages/database` em Prisma/PostgreSQL + `infra/docker-compose.yml`), com autenticação própria separada do Codex, workspaces com RBAC (`owner`, `admin`, `member`, `viewer`), sincronização idempotente do histórico gerado no desktop e compartilhamento explícito de reuniões entre membros — mantendo o desktop 100% utilizável localmente sem conta (**INV-04**), isolamento estrito de tenant e privacidade por padrão (**INV-07**), exclusão efetiva em cascata sem ressurreição por retries (**INV-11**) e zero vazamento de conteúdo sensível em logs (**INV-12**).

**DONE MEANS:**
- `infra/docker-compose.yml` sobe PostgreSQL descartável (`pgvector/pgvector:pg17`, pronto para o Marco 006) para desenvolvimento local e testes de integração. No CI, o job `verify (ubuntu-latest)` provisiona um service container PostgreSQL com `PAUTA_REQUIRE_DB_TESTS=1` (impedindo skip silencioso dos testes de integração de banco), enquanto `verify (windows-latest)` executa a suíte TS/Rust/Windows completa (e roda integração de banco sempre que `DATABASE_URL` estiver presente).
- Pacote `@pauta/database` (Prisma + PostgreSQL) com schema e migrations versionadas para `User`, `AuthSession`, `Workspace`, `Membership`, `Meeting`, `MeetingShare`, `DeletedMeetingTombstone`, `TranscriptSegment`, `CaptureGap`, `Note`, `SummaryVersion`, `Decision`, `ActionItem` e `AuditLog`.
- Política pura de autorização (RBAC + membership ativa + visibilidade) em `@pauta/shared` coberta por property tests (`fast-check`) provando **INV-07** em toda a matriz `(role, visibility, isOwner, isSameWorkspace, isExplicitlyShared, ownerIsActiveMember)`, inclusive que `owner`/`admin` **não** têm acesso implícito a reuniões `private` de outros membros e que ex-membros perdem todo acesso imediatamente.
- API Fastify (`apps/api`) sob `/v1` com validação estrita de payload (Zod), erros padronizados, precedência explícita `404` vs `403`, paginação por cursor, autenticação própria (`register`, `login`, `refresh` atômico com rotação e detecção de reuso, `logout`, `me`) totalmente separada da sessão do Codex, gestão concorrente segura de workspaces/membros (lock de workspace garantindo sempre ao menos um `owner`), sincronização idempotente com controle de concorrência otimista (`syncRevision`), proteção anti-ressurreição via `DeletedMeetingTombstone` (`410 Gone`), compartilhamento explícito e exclusão definitiva (`ON DELETE CASCADE` — **INV-11**).
- Logger estruturado na API filtrando estritamente transcrições, notas, senhas, hashes e tokens (**INV-12**), validado por testes automatizados.
- Integração opt-in no desktop (`apps/desktop/src-tauri` + `apps/desktop/src`): login/logout na conta Pauta com tokens no cofre do SO (separados do Codex e da Deepgram), refresh serializado por mutex, seleção/criação de workspace, fila persistente de sincronização (`SQLite v4`, `sync_queue` ordenada por reunião), visualização de reuniões compartilhadas do workspace (com reconciliação e purga de cópias revogadas ao reconectar) e controle de visibilidade/compartilhamento no detalhe da reunião — sem nenhuma chamada de rede quando o usuário não conectou uma conta (**INV-04**).
- `pnpm verify` 100% verde localmente e no CI, sem dependências pagas ou serviços externos.

**NEVER:**
- Reaproveitar, enviar ou armazenar tokens do ChatGPT/Codex ou chaves Deepgram na API ou no PostgreSQL (a autenticação do produto é 100% separada da autenticação do Codex).
- Enviar dados do desktop para a API sem que o usuário tenha entrado e conectado explicitamente um workspace (**INV-04**).
- Conceder acesso implícito a `owner` ou `admin` sobre reuniões `private` de outro membro do workspace (**INV-07**).
- Vazar existência de workspaces ou reuniões não legíveis (recurso fora do workspace ou não legível retorna `404`).
- Permitir que um `upsert` antigo na fila offline recrie uma reunião já excluída (**INV-11**).
- Armazenar senhas ou refresh tokens em texto puro no banco, ou logar transcrições, notas, senhas ou tokens (**INV-12**).
- Aplicar migrations em banco real de produção; migrations entram via PR e rodam apenas em ambientes descartáveis.
- Usar n8n, 9router ou serviços pagos de autenticação/banco.
- Misturar mudanças de CI/verificação (`.github/**`, `scripts/verify.mjs`, `biome.json`, `turbo.json`) no mesmo PR de código de produto.
- Implementar escopo de marcos futuros: busca semântica/embeddings/chat (006), Redis/BullMQ/worker/automações/ClickUp/webhooks (007), MCP server (008) ou dashboard web `apps/web` (009).

---

## 1. Contratos compartilhados e política RBAC (`packages/shared`)

- **R1.1 (Tipos de domínio e autorização):**
  - Definir `WorkspaceRole = "owner" | "admin" | "member" | "viewer"`.
  - Definir `MeetingVisibility = "private" | "shared" | "workspace"` (padrão sempre `"private"`).
  - Definir `MeetingType = "technical" | "commercial" | "management" | "general"` (compatível com templates da Spec 004).
  - Definir formato padronizado de erro da API (`ApiErrorEnvelope = { error: { code: string; message: string; details?: unknown } }`) e paginação por cursor (`PaginatedResponse<T>`).
- **R1.2 (Matriz pura de autorização — INV-07):**
  - Exportar funções puras (`canReadMeeting`, `canWriteMeeting`, `canDeleteMeeting`, `canShareMeeting`, `canManageWorkspaceMembers`, `canCreateMeetingInWorkspace`), sempre exigindo **membership ativa** (`actorRole !== null` no mesmo `workspaceId`):
    - **Leitura de reunião (`canReadMeeting`):** `actorIsActiveMember` **E** (`ownerId === actorId` **OU** `visibility === "workspace"` **OU** (`visibility === "shared"` **E** `actorId` consta em `sharedWithUserIds`)). `owner`/`admin` **não** burlam `visibility === "private"`.
    - **Escrita e compartilhamento de reunião (`canWriteMeeting`, `canShareMeeting`):** `actorIsActiveMember` **E** `ownerId === actorId` **E** `actorRole !== "viewer"`.
    - **Exclusão de reunião (`canDeleteMeeting`):** exige `canReadMeeting` **E** (`ownerId === actorId` — inclusive se o dono tiver sido rebaixado para `viewer`, preservando o direito de exclusão dos próprios dados — **OU** (`actorRole === "owner"` **E** `!ownerIsActiveMember` **E** `visibility !== "private"` — ou seja, reuniões `workspace` órfãs ou reuniões `shared` órfãs nas quais o próprio `owner` já conste em `sharedWithUserIds`, preservando `canDeleteMeeting => canReadMeeting` sem exceção à precedência `404`)).
    - **Criação de reunião no workspace (`canCreateMeetingInWorkspace`):** `actorRole` em `["owner", "admin", "member"]` (`viewer` nunca cria).
    - **Gestão de membros do workspace (`canManageWorkspaceMembers`):** `actorRole` em `["owner", "admin"]`; promover/rebaixar/remover um `owner` exige `actorRole === "owner"` e nunca pode deixar o workspace sem nenhum `owner`.
  - **Precedência explícita `404` vs `403`:**
    - Se o solicitante **não** é membro ativo do workspace **ou** não satisfaz `canReadMeeting` para a reunião alvo -> **`404 Not Found`** (nunca revela existência de recursos fora do escopo autorizado).
    - Se o solicitante é membro ativo do workspace (e, em rotas de reunião, satisfaz `canReadMeeting`), mas não tem permissão para a operação solicitada (ex.: `viewer` tentando criar/editar/compartilhar, `member` tentando gerenciar membros, `admin` tentando alterar um `owner`) -> **`403 Forbidden`**.
  - Coberta por property tests (`fast-check`) provando **INV-07**.

---

## 2. Persistência PostgreSQL e Prisma (`packages/database` e `infra/`)

- **R2.1 (Ambiente descartável Docker e contrato de CI):**
  - `infra/docker-compose.yml` com serviço `postgres` (`pgvector/pgvector:pg17`), porta configurável e credenciais de desenvolvimento local nunca usadas em produção.
  - Em `scripts/verify.mjs`: quando `packages/database` ou `apps/api` existirem, executa testes de integração contra `DATABASE_URL` descartável; se `PAUTA_REQUIRE_DB_TESTS=1` (ativo no job `verify (ubuntu-latest)` no CI) e `DATABASE_URL` estiver ausente ou inacessível, o `verify` falha imediatamente (nunca pula testes de banco silenciosamente). No job `verify (windows-latest)`, `pnpm verify` roda todas as suítes TS unitárias, Biome, typecheck e `cargo test` Windows (e roda integração de banco se `DATABASE_URL` estiver configurada).
- **R2.2 (Schema relacional e integridade):**
  - `User`: `id` (UUID), `email` (normalizado em minúsculas, único), `name`, `passwordHash` (`scrypt` com salt aleatório por usuário), `createdAt`, `updatedAt`.
  - `AuthSession`: `id`, `userId` (FK `ON DELETE CASCADE`), `refreshTokenHash` (SHA-256 hex, único), `familyId` (UUID da família de sessão), `rotatedAt` (nullable), `replacedBySessionId` (nullable), `expiresAt`, `revokedAt`, `createdAt`, `lastUsedAt`.
  - `Workspace`: `id`, `name`, `slug` (único), `createdAt`, `updatedAt`.
  - `Membership`: `id`, `workspaceId` (FK `ON DELETE CASCADE`), `userId` (FK `ON DELETE CASCADE`), `role`, `createdAt`, único em `(workspaceId, userId)`.
  - `Meeting`: `id` (ID gerado localmente pelo cliente para idempotência), `workspaceId` (FK `ON DELETE CASCADE`), `ownerId` (FK `User`), `title`, `type`, `visibility` (default `private`), `sttProvider`, `status`, `failedStage`, `startedAt`, `endedAt`, `durationMs`, `billableDurationMs`, `gapCount`, `interrupted`, `syncRevision` (Int, default `1`), `createdAt`, `updatedAt`.
  - `MeetingShare`: `id`, `meetingId` (FK `ON DELETE CASCADE`), `userId` (FK `ON DELETE CASCADE`), `grantedById`, `createdAt`, único em `(meetingId, userId)`.
  - `DeletedMeetingTombstone`: `meetingId` (PK), `deletedAt` — armazena **apenas** o identificador opaco excluído e o timestamp (zero conteúdo/título/transcrição/nota/metadado pessoal, preservando **INV-11**) para impedir que um retry antigo de `PUT /v1/meetings/:id` ressuscite uma reunião excluída.
  - `TranscriptSegment`, `CaptureGap`, `Note` (com `revision` Int), `SummaryVersion` (ID gerado pelo cliente + `revision` Int), `Decision` (ID gerado pelo cliente), `ActionItem` (ID gerado pelo cliente): todas com FK `meetingId` usando `ON DELETE CASCADE` (**INV-11**).
  - `AuditLog`: `id`, `workspaceId`, `actorId`, `action`, `resourceType`, `resourceId`, `createdAt` (nunca armazena transcrição, notas ou segredos — **INV-12**).
- **R2.3 (Isolamento de migrations):**
  - Migrations geradas via Prisma Migrate e aplicadas exclusivamente em bancos de desenvolvimento/teste descartáveis.

---

## 3. API Fastify (`/v1`) (`apps/api`)

- **R3.1 (Autenticação própria — separada do Codex):**
  - `POST /v1/auth/register`: valida e-mail/senha (mín. 10 caracteres)/nome, gera hash com `crypto.scrypt` + salt aleatório e `timingSafeEqual` na verificação, cria sessão e devolve `{ user, accessToken, refreshToken, expiresAt }`.
  - `POST /v1/auth/login`: autentica credenciais sem enumerar se e-mail existe (resposta uniforme `401` em credenciais inválidas).
  - `POST /v1/auth/refresh`:
    - Executa consumo **atômico** dentro de transação PostgreSQL (`SELECT ... FOR UPDATE` na linha `AuthSession` pelo `refreshTokenHash`):
    - Se a sessão estiver ativa (`revokedAt IS NULL` e `rotatedAt IS NULL` e não expirada): marca `rotatedAt = now`, cria nova sessão sucessora na mesma `familyId` com novo `refreshToken` (armazenado apenas como hash SHA-256), grava `replacedBySessionId` e retorna o novo par de tokens.
    - Se a sessão já tiver `rotatedAt IS NOT NULL`:
      - Se a sessão sucessora **já foi utilizada** (`successor.lastUsedAt IS NOT NULL`) **ou** já passou a janela curta de tolerância de resposta perdida (`> 15s` desde `rotatedAt`): trata como reuso malicioso, revoga **toda** a `familyId` (`revokedAt = now`) e retorna `401` (`refresh_token_reused`).
      - Se ainda está dentro da janela de `15s` e a sucessora nunca foi usada (`successor.lastUsedAt IS NULL`): retorna `401` (`refresh_already_rotated`) **sem** revogar a família inteira (e nunca armazena nem reenvia token em texto puro); o cliente solicita novo login preservando todos os dados locais.
    - Se a sessão já estiver revogada ou expirada: retorna `401`.
  - `POST /v1/auth/logout`: revoga a sessão atual.
  - `GET /v1/auth/me`: retorna perfil do usuário autenticado e lista de seus workspaces/papéis.
  - `accessToken` assinado com `HMAC-SHA256` (`iss`/`aud`/`sub`/`exp`/`jti`) usando `PAUTA_AUTH_SECRET` (mín. 32 bytes; falha no startup se ausente ou fraco).
- **R3.2 (Workspaces, membros e proteção concorrente ao último `owner`):**
  - `POST /v1/workspaces`: cria workspace (gera/valida `slug`) e cria `Membership` do solicitante como `owner` na mesma transação.
  - `GET /v1/workspaces`: lista workspaces onde o usuário possui `Membership`.
  - `GET /v1/workspaces/:id/members`: lista membros do workspace (requer membership ativa; não-membro recebe `404`).
  - `POST /v1/workspaces/:id/members`: adiciona usuário cadastrado por `email` com papel `admin | member | viewer` (ou `owner` apenas se solicitante for `owner`). Registra `AuditLog`.
  - `PATCH /v1/workspaces/:id/members/:userId`: dentro de transação com **lock exclusivo na linha do workspace (`SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`)**, valida `canManageWorkspaceMembers`, garante que restará pelo menos 1 `owner` (retornando `409 last_owner_protected` em caso contrário) e atualiza o papel. Registra `AuditLog`.
  - `DELETE /v1/workspaces/:id/members/:userId`: dentro de transação com **lock exclusivo no workspace (`SELECT id FROM workspaces WHERE id = $1 FOR UPDATE`)**:
    1. Garante que o workspace não fique sem `owner` (`409 last_owner_protected`).
    2. Remove o `Membership` do usuário no workspace.
    3. Remove todos os `MeetingShare` desse usuário em reuniões do workspace (revogação imediata no servidor — **INV-07**).
    4. **Destino das reuniões impactadas no workspace:**
       - Toda reunião do workspace que ficar **sem nenhum leitor autorizado** após os passos 2 e 3 — isto é, reuniões `private` do membro removido **e** reuniões `shared` cujo `ownerId` não é mais membro ativo e que ficarem sem nenhum destinatário restante em `MeetingShare` (seja na saída do próprio dono, seja na saída do último destinatário de uma reunião já órfã) — é excluída em cascata (`ON DELETE CASCADE`) e recebe `DeletedMeetingTombstone` (sob `pg_advisory_xact_lock` por `meetingId`), evitando dados órfãos inacessíveis (**INV-07** e **INV-11**).
       - Reuniões `workspace` e reuniões `shared` que ainda possuam ao menos um destinatário ativo permanecem legíveis aos membros autorizados do workspace (sem dono ativo para edição quando o dono saiu; um `owner` do workspace pode excluir uma reunião órfã apenas quando também satisfaz `canReadMeeting`, respeitando sem exceções a precedência `404`).
    5. Registra `AuditLog`.
- **R3.3 (Reuniões, sincronização idempotente, concorrência otimista, compartilhamento e exclusão):**
  - **Todas** as rotas abaixo exigem **membership ativa** no `workspaceId` da reunião e aplicam a política completa de `@pauta/shared` (R1.2) + precedência `404`/`403`.
  - **Serialização de mutações concorrentes por `meetingId` (anti-ressurreição — INV-11):** todas as rotas mutadoras de reunião (`PUT /v1/meetings/:id`, `/segments`, `/notes`, `/summary`, `/sharing`, `DELETE /v1/meetings/:id` e a limpeza em cascata na remoção de membro) executam em transação PostgreSQL adquirindo primeiro `pg_advisory_xact_lock(hashtextextended(meetingId, 0))` antes de checar `DeletedMeetingTombstone` e gravar/excluir — impedindo que um `PUT` concorrente passe pela verificação antes do `DELETE` e ressuscite a reunião após a exclusão.
  - **Política explícita de revisão/conflito por endpoint:**
    - Endpoints de snapshot (`PUT /v1/meetings/:id`, `PUT /v1/meetings/:id/notes`, `PUT /v1/meetings/:id/sharing` e atualização de revisões em `PUT /v1/meetings/:id/summary`): aplicam concorrência otimista via `baseRevision` (`Meeting.syncRevision`, `Note.revision` ou `SummaryVersion.revision`) e rejeitam snapshots obsoletos com `409 Conflict` (`stale_revision`, informando `currentRevision`).
    - Endpoint aditivo por entidade (`PUT /v1/meetings/:id/segments`): segmentos finais e lacunas são imutáveis por `id` e mesclados de forma aditiva/idempotente (não apagam segmentos mais novos de outro dispositivo, portanto não aplicam `409 stale_revision`; ainda respeitam lock por `meetingId` e `410 Gone` pós-exclusão).
  - `GET /v1/meetings?workspaceId=<id>&cursor=<id>&limit=<n>`: lista paginada (`limit` 1–50, default 20) aplicando obrigatoriamente o filtro de membership ativa, tenant e visibilidade no SQL (**INV-07**).
  - `PUT /v1/meetings/:id`: upsert idempotente da reunião usando `id` gerado localmente (sob `pg_advisory_xact_lock` por `meetingId`):
    - Primeiro verifica `DeletedMeetingTombstone`: se o `id` já foi excluído, retorna `410 Gone` (`meeting_deleted`) e **nunca** recria (**INV-11**).
    - Se não existir: exige `canCreateMeetingInWorkspace` no `workspaceId` informado e cria com `ownerId = currentUser.id`, `visibility = "private"` (ou visibilidade explicitada) e `syncRevision = 1`.
    - Se já existir: exige `existing.workspaceId === payload.workspaceId` e `canWriteMeeting` (membership ativa + `ownerId === currentUser.id` + `role !== "viewer"`). Tentativa por ex-membro, outro workspace ou outro usuário que não lê a reunião retorna `404`; `viewer` que lê a própria reunião recebe `403`.
    - **Concorrência otimista:** aceita `baseRevision` opcional (obrigatório em atualizações de reunião já sincronizada). Se `baseRevision < existing.syncRevision`, rejeita com `409 Conflict` (`stale_revision`, informando `currentRevision`) — impedindo que uma instalação antiga sobrescreva alterações mais novas. Reenvio idempotente com mesma `idempotencyKey` (ou mesmo payload sem divergência na revisão atual) devolve `200` sem duplicar nem avançar artificialmente o estado.
    - Valida coerência de `MeetingStatus` e `failedStage` contra a máquina de estados de `@pauta/shared` (**INV-06**).
  - `GET /v1/meetings/:id`: exige `canReadMeeting` (retorna `404` se não autorizado); devolve reunião (com `syncRevision`), segmentos ordenados, lacunas, nota (com `revision`), resumo mais recente (com `revision`, decisões e tarefas) e, se `ownerId === currentUser.id`, lista `sharedWithUserIds`.
  - `PUT /v1/meetings/:id/segments`: sob `pg_advisory_xact_lock`, exige `canWriteMeeting` (incluindo membership ativa) e não existir tombstone (`410`); sincronização aditiva e idempotente por `segment.id` e `gap.id`, validando `startMs <= endMs` (**INV-02**).
  - `PUT /v1/meetings/:id/notes`: sob `pg_advisory_xact_lock`, exige `canWriteMeeting`, não existir tombstone (`410`) e `baseRevision` coerente com `Note.revision` (`409 stale_revision` se obsoleto); idempotente em retry da mesma revisão/conteúdo.
  - `PUT /v1/meetings/:id/summary`: sob `pg_advisory_xact_lock`, exige `canWriteMeeting`, não existir tombstone (`410`), valida o payload com `@pauta/ai-engine` (**INV-05**) e faz **upsert idempotente por `summaryVersionId`** (e pelos IDs estáveis de `Decision` e `ActionItem`), exigindo `baseRevision` coerente com `SummaryVersion.revision` quando a versão já existir (`409 stale_revision` se obsoleto) — garantindo que retries nunca criem versões duplicadas nem sobrescrevam revisões humanas mais recentes de decisões/tarefas.
  - `PUT /v1/meetings/:id/sharing`: sob `pg_advisory_xact_lock`, exige `canShareMeeting` (membership ativa + dono + não-viewer), não existir tombstone (`410`) e `baseRevision` coerente com `Meeting.syncRevision` (`409 stale_revision`); atualiza `visibility` (`private | shared | workspace`) e `sharedWithUserIds`. Valida que todos os `sharedWithUserIds` possuem `Membership` ativo no mesmo `workspaceId` (`400` se algum não pertencer). Quando `visibility === "private"`, limpa `MeetingShare`. Registra `AuditLog`.
  - `DELETE /v1/meetings/:id`: sob `pg_advisory_xact_lock`, exige `canDeleteMeeting` (sempre implicando `canReadMeeting`; fora do escopo retorna `404`, legível sem permissão retorna `403`); na mesma transação remove `Meeting` (`ON DELETE CASCADE` em todas as filhas — **INV-11**), grava `DeletedMeetingTombstone(meetingId, now)` e registra `AuditLog` (sem conteúdo da reunião).
- **R3.4 (Segurança e observabilidade — INV-12):**
  - Desabilitar log automático de bodies/headers sensíveis no Fastify; usar serializer/redator derivado de `sanitizeLogPayload` de `@pauta/shared` bloqueando `authorization`, `password`, `token`, `refreshToken`, `text`, `segments`, `notes`, `summary`.
  - Limites explícitos de payload (`bodyLimit`) e cabeçalhos de segurança básicos.

---

## 4. Integração Desktop (`apps/desktop/src-tauri` e `apps/desktop/src`)

- **R4.1 (Cofre de sessão Pauta e isolamento — INV-04, INV-12):**
  - Estender `secrets.rs` com slots dedicados para a sessão da conta Pauta (`api_base_url`, `access_token`, `refresh_token`, `user_email`), isolados dos slots de Deepgram e Codex.
  - Sem conta conectada e workspace selecionado, **zero** chamadas HTTP são feitas à API; todas as funcionalidades locais (captura, Whisper, Deepgram, Codex local) continuam operando normalmente.
  - Refresh de sessão no cliente HTTP serializado via `Mutex` single-flight (evitando duas chamadas concorrentes de `/v1/auth/refresh`); se o servidor retornar `401` irrecuperável, marca a sessão como expirada para novo login sem perder nenhum dado local ou item pendente da `sync_queue`.
- **R4.2 (SQLite v4, fila ordenada e fronteira de cache offline):**
  - Migration idempotente (`PRAGMA user_version = 4`) adicionando colunas em `meetings` (`workspace_id`, `visibility`, `owner_id`, `sync_revision`, `synced_at`, `remote_readonly`) e tabela `sync_queue` (`id` AUTOINCREMENT, `meeting_id`, `operation`: `upsert_meeting | delete_meeting`, `attempts`, `last_error`, `created_at`, `updated_at`).
  - **Ordenação e anti-ressurreição na fila:**
    - A fila é processada estritamente em ordem FIFO por `meeting_id`.
    - Enfileirar `delete_meeting` para um `meeting_id` remove atomicamente na mesma transação SQLite qualquer `upsert_meeting` pendente desse mesmo `meeting_id`.
    - Se a API responder `410 Gone` (`meeting_deleted`) para um `upsert_meeting`, o desktop descarta o item da fila e remove qualquer cópia remota obsoleta.
    - Se a API responder `409 Conflict` (`stale_revision`), o desktop registra o conflito para o usuário/atualiza o snapshot remoto sem sobrescrever silenciosamente dados mais novos.
  - **Fronteira de revogação offline (reuniões compartilhadas):**
    - A revogação de acesso (`MeetingShare` ou remoção do workspace) é imediata no servidor. Cópias `remote_readonly` previamente sincronizadas para o SQLite de um cliente **offline** não podem ser removidas remotamente enquanto o dispositivo estiver desconectado; assim que o cliente reconecta e reconcilia com `GET /v1/meetings` (ou recebe `404`/`410`), todas as reuniões `remote_readonly` revogadas ou ausentes são purgadas imediatamente do SQLite local (com `secure_delete`).
- **R4.3 (UI Desktop — Ajustes, Workspaces e Compartilhamento):**
  - Em **Ajustes**: seção **Conta e Workspace** (URL do servidor self-hosted ou padrão, entrar/criar conta, listar/criar workspace, alternar workspace ativo, sair, status de sincronização e botão **Sincronizar agora**).
  - Na **Sidebar**: alternância ou agrupamento discreto entre reuniões locais/minhas e compartilhadas comigo no workspace ativo (badge somente leitura para reuniões compartilhadas por outros membros).
  - No **Detalhe da reunião** (`MeetingDetailView.tsx`): botão/popover **Compartilhar** (somente para o dono não-`viewer` de reunião sincronizada) para alternar `Privada` / `Compartilhada` / `Workspace` e selecionar membros do workspace; reuniões compartilhadas recebidas de outros membros abrem em modo somente leitura (sem editar título/notas nem excluir).

---

## 5. Critérios de aceite

1. `pnpm verify` passa 100% localmente e no CI: `verify (ubuntu-latest)` roda com service container PostgreSQL + `PAUTA_REQUIRE_DB_TESTS=1` (zero skip silencioso); `verify (windows-latest)` valida toda a suíte TS/Rust/Windows.
2. Property tests (`fast-check`) + testes de integração contra PostgreSQL real provam **INV-07** e precedência `404`/`403`:
   - Usuário de outro workspace ou ex-membro (mesmo com `accessToken` ainda válido) recebe `404` ao tentar listar, ler, editar, sincronizar, compartilhar ou excluir reuniões do workspace anterior.
   - `owner`/`admin` de um workspace recebe `404` ao tentar ler/editar/excluir reunião `private` de outro membro e nunca a vê na listagem.
   - Remover um membro revoga imediatamente seus `MeetingShare`, exclui em cascata (com tombstone) qualquer reunião do workspace que fique sem leitores autorizados (reuniões `private` do membro removido ou `shared` órfãs sem destinatários restantes, inclusive quando quem sai é o último destinatário de uma reunião cujo dono já havia saído) e mantém legíveis reuniões `workspace` e reuniões `shared` com destinatários ativos.
   - `viewer` lê reuniões autorizadas e recebe `403` ao tentar criar reunião ou editar/compartilhar reunião que consegue ler; dono rebaixado a `viewer` ainda pode ler e excluir suas próprias reuniões, mas recebe `403` ao editá-las/compartilhá-las.
3. Testes de concorrência contra PostgreSQL provam que duas remoções/rebaixamentos simultâneos de `owner` nunca deixam o workspace sem nenhum `owner` (**INV-16**).
4. Testes de idempotência, conflito e corrida concorrente provam:
   - Reenviar `PUT /v1/meetings/:id`, `/segments`, `/notes` e `/summary` (mesmo `summaryVersionId`) múltiplas vezes não cria duplicatas e nunca transfere propriedade entre usuários ou workspaces (**INV-15**).
   - Snapshot obsoleto (`baseRevision` desatualizada) nos endpoints com revisão otimista (`PUT /v1/meetings/:id`, `/notes`, `/sharing` e atualização de versão existente em `/summary`) recebe `409 Conflict` e não sobrescreve dados mais novos; `/segments` permanece aditivo/idempotente por ID.
   - Tanto retry de `PUT /v1/meetings/:id` (e sub-rotas) **após** `DELETE /v1/meetings/:id` quanto **corrida concorrente** (`Promise.all([PUT, DELETE])` sobre o mesmo `meetingId`) nunca ressuscitam conteúdo excluído após o commit do `DELETE` (**INV-11**).
5. Testes de exclusão provam **INV-11**: após `DELETE /v1/meetings/:id`, nenhuma rota retorna a reunião, segmentos, lacunas, notas, resumos, decisões, tarefas ou compartilhamentos, e a `DeletedMeetingTombstone` contém apenas `(meetingId, deletedAt)`.
6. Testes de segurança e logging provam **INV-12** e rotação atômica de sessão: nem senhas, nem tokens, nem transcrições, nem notas aparecem nos logs; duas chamadas concorrentes de `/v1/auth/refresh` consomem o token atomicamente; reuso após uso da sucessora (ou após janela de 15s) revoga toda a `familyId`.
7. Testes do desktop (Rust + Vitest) provam **INV-04** (zero requisições à API quando desconectado), fila FIFO offline→online com remoção de `upsert` pendente ao excluir, purga de `remote_readonly` revogada ao reconectar e fluxo completo de entrar, criar workspace, sincronizar histórico e compartilhar uma reunião com um membro.
