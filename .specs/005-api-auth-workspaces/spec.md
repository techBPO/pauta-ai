# Spec 005: API, auth e workspaces

**GOAL:** criar o backend central do Pauta (`apps/api` em Fastify + `packages/database` em Prisma/PostgreSQL + `infra/docker-compose.yml`), com autenticação própria separada do Codex, workspaces com RBAC (`owner`, `admin`, `member`, `viewer`), sincronização idempotente do histórico gerado no desktop e compartilhamento explícito de reuniões entre membros — mantendo o desktop 100% utilizável localmente sem conta (**INV-04**), isolamento estrito de tenant e privacidade por padrão (**INV-07**), exclusão efetiva em cascata (**INV-11**) e zero vazamento de conteúdo sensível em logs (**INV-12**).

**DONE MEANS:**
- `infra/docker-compose.yml` sobe PostgreSQL descartável (imagem compatível com `pgvector` para o Marco 006) para desenvolvimento local e testes de integração; `pnpm verify` executa os testes de integração contra PostgreSQL descartável no CI (Linux e Windows quando suportado, ou serviço dedicado no CI).
- Pacote `@pauta/database` (Prisma + PostgreSQL) com schema e migrations versionadas para `User`, `AuthSession`, `Workspace`, `Membership`, `Meeting`, `MeetingShare`, `TranscriptSegment`, `CaptureGap`, `Note`, `SummaryVersion`, `Decision`, `ActionItem` e `AuditLog`.
- Política pura de autorização (RBAC + visibilidade + pertencimento ao workspace) em `@pauta/shared` coberta por property tests (`fast-check`) provando **INV-07** em toda a matriz `(role, visibility, isOwner, isSameWorkspace, isExplicitlyShared)`, inclusive que `owner`/`admin` **não** têm acesso implícito a reuniões `private` de outros membros.
- API Fastify (`apps/api`) sob `/v1` com validação estrita de payload (Zod), erros padronizados, paginação por cursor, autenticação própria (`register`, `login`, `refresh` rotativo com detecção de reuso, `logout`, `me`) totalmente separada da sessão do Codex, gestão de workspaces e membros, sincronização idempotente de reuniões/segmentos/lacunas/notas/resumos, compartilhamento explícito e exclusão definitiva (`ON DELETE CASCADE` — **INV-11**).
- Logger estruturado na API filtrando estritamente transcrições, notas, senhas, hashes e tokens (**INV-12**), validado por testes automatizados.
- Integração opt-in no desktop (`apps/desktop/src-tauri` + `apps/desktop/src`): login/logout na conta Pauta com tokens no cofre do SO (separados do Codex e da Deepgram), seleção/criação de workspace, fila persistente de sincronização (`SQLite v4`, `sync_queue`) com retry seguro offline→online, visualização de reuniões compartilhadas do workspace e controle de visibilidade/compartilhamento no detalhe da reunião — sem nenhuma chamada de rede quando o usuário não conectou uma conta (**INV-04**).
- `pnpm verify` 100% verde localmente e no CI, sem dependências pagas ou serviços externos.

**NEVER:**
- Reaproveitar, enviar ou armazenar tokens do ChatGPT/Codex ou chaves Deepgram na API ou no PostgreSQL (a autenticação do produto é 100% separada da autenticação do Codex).
- Enviar dados do desktop para a API sem que o usuário tenha entrado e conectado explicitamente um workspace (**INV-04**).
- Conceder acesso implícito a `owner` ou `admin` sobre reuniões `private` de outro membro do workspace (**INV-07**).
- Vazar existência de workspaces ou reuniões de outro tenant/usuário (acesso não autorizado a recurso de outro usuário/tenant retorna `404`).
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
  - Exportar funções puras (`canReadMeeting`, `canWriteMeeting`, `canDeleteMeeting`, `canShareMeeting`, `canManageWorkspaceMembers`, `canCreateMeetingInWorkspace`):
    - **Leitura de reunião:** usuário pertence ao mesmo `workspaceId` **E** (`ownerId === userId` **OU** `visibility === "workspace"` **OU** (`visibility === "shared"` **E** `userId` consta em `sharedWithUserIds`)). `owner`/`admin` **não** burlam `visibility === "private"`.
    - **Escrita, exclusão e compartilhamento de reunião:** usuário pertence ao mesmo `workspaceId` **E** `ownerId === userId` **E** `role !== "viewer"`.
    - **Criação de reunião no workspace:** `role` em `["owner", "admin", "member"]` (`viewer` nunca cria).
    - **Gestão de membros do workspace:** `role` em `["owner", "admin"]`; promover/rebaixar/remover um `owner` exige `role === "owner"` e nunca pode deixar o workspace sem nenhum `owner`.
  - Coberta por property tests (`fast-check`) provando **INV-07**.

---

## 2. Persistência PostgreSQL e Prisma (`packages/database` e `infra/`)

- **R2.1 (Ambiente descartável Docker):**
  - `infra/docker-compose.yml` com serviço `postgres` (`pgvector/pgvector:pg17`), porta configurável e credenciais de desenvolvimento local nunca usadas em produção.
- **R2.2 (Schema relacional e integridade):**
  - `User`: `id` (UUID), `email` (normalizado em minúsculas, único), `name`, `passwordHash` (`scrypt` com salt aleatório por usuário), `createdAt`, `updatedAt`.
  - `AuthSession`: `id`, `userId` (FK `ON DELETE CASCADE`), `refreshTokenHash` (SHA-256 hex, único), `familyId` (para detecção de reuso de refresh token), `expiresAt`, `revokedAt`, `createdAt`, `lastUsedAt`.
  - `Workspace`: `id`, `name`, `slug` (único), `createdAt`, `updatedAt`.
  - `Membership`: `id`, `workspaceId` (FK `ON DELETE CASCADE`), `userId` (FK `ON DELETE CASCADE`), `role`, `createdAt`, único em `(workspaceId, userId)`.
  - `Meeting`: `id` (ID gerado localmente pelo cliente para idempotência), `workspaceId` (FK `ON DELETE CASCADE`), `ownerId` (FK `User`), `title`, `type`, `visibility` (default `private`), `sttProvider`, `status`, `failedStage`, `startedAt`, `endedAt`, `durationMs`, `billableDurationMs`, `gapCount`, `interrupted`, `createdAt`, `updatedAt`.
  - `MeetingShare`: `id`, `meetingId` (FK `ON DELETE CASCADE`), `userId` (FK `ON DELETE CASCADE`), `grantedById`, `createdAt`, único em `(meetingId, userId)`.
  - `TranscriptSegment`, `CaptureGap`, `Note`, `SummaryVersion`, `Decision`, `ActionItem`: todas com FK `meetingId` usando `ON DELETE CASCADE` (**INV-11**).
  - `AuditLog`: `id`, `workspaceId`, `actorId`, `action`, `resourceType`, `resourceId`, `createdAt` (nunca armazena transcrição, notas, e-mail de terceiros fora do escopo ou segredos — **INV-12**).
- **R2.3 (Isolamento de migrations):**
  - Migrations geradas via Prisma Migrate e aplicadas exclusivamente em bancos de desenvolvimento/teste descartáveis.

---

## 3. API Fastify (`/v1`) (`apps/api`)

- **R3.1 (Autenticação própria — separada do Codex):**
  - `POST /v1/auth/register`: valida e-mail/senha (mín. 10 caracteres)/nome, gera hash com `crypto.scrypt` + salt aleatório e `timingSafeEqual` na verificação, cria sessão e devolve `{ user, accessToken, refreshToken, expiresAt }`.
  - `POST /v1/auth/login`: autentica credenciais sem enumerar se e-mail existe (resposta uniforme `401` em credenciais inválidas).
  - `POST /v1/auth/refresh`: valida `refreshToken` (comparando hash SHA-256), rotaciona o token dentro da mesma `familyId`; se um token já revogado for reutilizado, revoga toda a família de sessões e retorna `401`.
  - `POST /v1/auth/logout`: revoga a sessão atual.
  - `GET /v1/auth/me`: retorna perfil do usuário autenticado e lista de seus workspaces/papéis.
  - `accessToken` assinado com `HMAC-SHA256` (ou JWT HS256 com `iss`/`aud`/`sub`/`exp`/`jti`) usando segredo configurado via `PAUTA_AUTH_SECRET` (mín. 32 bytes; falha no startup se ausente ou fraco).
- **R3.2 (Workspaces e membros):**
  - `POST /v1/workspaces`: cria workspace (gera/valida `slug`) e cria `Membership` do solicitante como `owner` na mesma transação.
  - `GET /v1/workspaces`: lista workspaces onde o usuário possui `Membership`.
  - `GET /v1/workspaces/:id/members`: lista membros do workspace (requer ser membro; não-membro recebe `404`).
  - `POST /v1/workspaces/:id/members`: adiciona usuário cadastrado por `email` com papel `admin | member | viewer` (ou `owner` apenas se solicitante for `owner`). Registra `AuditLog`.
  - `PATCH /v1/workspaces/:id/members/:userId`: altera papel respeitando a matriz RBAC e impedindo deixar o workspace sem `owner`. Registra `AuditLog`.
  - `DELETE /v1/workspaces/:id/members/:userId`: remove membro do workspace **e** apaga todos os `MeetingShare` desse usuário em reuniões daquele workspace na mesma transação (garantindo revogação imediata de leitura — **INV-07**). Registra `AuditLog`.
- **R3.3 (Reuniões, sincronização idempotente, compartilhamento e exclusão):**
  - `GET /v1/meetings?workspaceId=<id>&cursor=<id>&limit=<n>`: lista paginada (`limit` 1–50, default 20) aplicando obrigatoriamente o filtro de tenant e visibilidade no SQL (**INV-07**).
  - `PUT /v1/meetings/:id`: upsert idempotente da reunião usando o `id` gerado localmente.
    - Se não existir: exige papel `owner | admin | member` no `workspaceId` informado e cria com `ownerId = currentUser.id` e `visibility = "private"` (ou visibilidade explicitada pelo próprio dono).
    - Se já existir: exige `existing.ownerId === currentUser.id` **e** `existing.workspaceId === payload.workspaceId`; tentativa por outro usuário ou outro workspace retorna `404` (nunca sobrescreve nem transfere propriedade!).
    - Valida coerência de `MeetingStatus` e `failedStage` contra a máquina de estados de `@pauta/shared` (**INV-06**).
  - `GET /v1/meetings/:id`: retorna detalhe completo (reunião, segmentos ordenados, lacunas, nota, resumo mais recente com decisões/tarefas e, se solicitante for o dono, lista `sharedWithUserIds`); não autorizado retorna `404`.
  - `PUT /v1/meetings/:id/segments`: sincronização idempotente (upsert por `segment.id` e `gap.id`) preservando invariantes de monotonicidade/intervalo (`startMs <= endMs`) — apenas `ownerId`.
  - `PUT /v1/meetings/:id/notes`: atualiza nota manual — apenas `ownerId`.
  - `PUT /v1/meetings/:id/summary`: persiste versão de resumo/decisões/tarefas gerados localmente no desktop pelo Codex — apenas `ownerId`, validando contra `@pauta/ai-engine` (**INV-05**).
  - `PUT /v1/meetings/:id/sharing`: atualiza `visibility` (`private | shared | workspace`) e `sharedWithUserIds` — apenas `ownerId`. Valida que todos os `sharedWithUserIds` possuem `Membership` ativo no mesmo `workspaceId` (rejeitando `400` se algum usuário não pertencer ao workspace). Quando `visibility === "private"`, limpa `MeetingShare`. Registra `AuditLog`.
  - `DELETE /v1/meetings/:id`: exclusão permanente (`ON DELETE CASCADE`) removendo segmentos, lacunas, notas, resumos, decisões, tarefas e compartilhamentos (**INV-11**) — apenas `ownerId`. Registra `AuditLog` (sem conteúdo da reunião).
- **R3.4 (Segurança e observabilidade — INV-12):**
  - Desabilitar log automático de bodies/headers sensíveis no Fastify; usar serializer/redator derivado de `sanitizeLogPayload` de `@pauta/shared` bloqueando `authorization`, `password`, `token`, `refreshToken`, `text`, `segments`, `notes`, `summary`.
  - Limites explícitos de payload (`bodyLimit`) e cabeçalhos de segurança básicos.

---

## 4. Integração Desktop (`apps/desktop/src-tauri` e `apps/desktop/src`)

- **R4.1 (Cofre de sessão Pauta e isolamento — INV-04, INV-12):**
  - Estender `secrets.rs` com slots dedicados para a sessão da conta Pauta (`api_base_url`, `access_token`, `refresh_token`, `user_email`), isolados dos slots de Deepgram e Codex.
  - Sem conta conectada e workspace selecionado, **zero** chamadas HTTP são feitas à API; todas as funcionalidades locais (captura, Whisper, Deepgram, Codex local) continuam operando normalmente.
- **R4.2 (SQLite v4 e fila de sincronização idempotente):**
  - Migration idempotente (`PRAGMA user_version = 4`) adicionando colunas opcionais em `meetings` (`workspace_id`, `visibility`, `owner_id`, `synced_at`, `remote_readonly`) e tabela `sync_queue` (`id`, `meeting_id`, `operation`: `upsert_meeting | delete_meeting`, `attempts`, `last_error`, `created_at`, `updated_at`).
  - Operações locais (finalizar transcrição, editar título/notas, gerar/revisar resumo, excluir reunião) enfileiram sync apenas quando a sincronização com workspace está ativa.
  - Worker interno de sync no desktop processa a fila com idempotência (`PUT /v1/meetings/:id`, `/segments`, `/notes`, `/summary`, `DELETE /v1/meetings/:id`), faz refresh automático do token quando `401` e retoma automaticamente quando a conectividade volta (ou sob botão manual **Sincronizar agora**).
- **R4.3 (UI Desktop — Ajustes, Workspaces e Compartilhamento):**
  - Em **Ajustes**: seção **Conta e Workspace** (URL do servidor self-hosted ou padrão, entrar/criar conta, listar/criar workspace, alternar workspace ativo, sair, status de sincronização e botão **Sincronizar agora**).
  - Na **Sidebar**: alternância ou agrupamento discreto entre reuniões locais/minhas e compartilhadas comigo no workspace ativo (badge somente leitura para reuniões compartilhadas por outros membros).
  - No **Detalhe da reunião** (`MeetingDetailView.tsx`): botão/popover **Compartilhar** (somente para o dono de reunião sincronizada) para alternar `Privada` / `Compartilhada` / `Workspace` e selecionar membros do workspace; reuniões compartilhadas recebidas de outros membros abrem em modo somente leitura (sem editar título/notas nem excluir).

---

## 5. Critérios de aceite

1. `pnpm verify` passa 100% localmente e no CI, incluindo testes de integração da API contra PostgreSQL descartável (Docker / GitHub Actions service).
2. Property tests (`fast-check`) + testes de integração contra PostgreSQL real provam **INV-07**:
   - Usuário de outro workspace nunca lista, lê, edita, compartilha ou exclui reunião (`404`).
   - `owner`/`admin` de um workspace nunca lê, lista, edita ou exclui reunião `private` de outro membro.
   - Remover um membro do workspace revoga imediatamente seu acesso a reuniões `shared` e `workspace`.
   - `viewer` consegue ler reuniões compartilhadas/do workspace, mas recebe `403` ao tentar criar/editar/excluir.
3. Testes de idempotência provam que reenviar `PUT /v1/meetings/:id` e `PUT /v1/meetings/:id/segments` múltiplas vezes com os mesmos IDs produz exatamente os mesmos registros sem duplicação e nunca permite sobrescrita por outro usuário/workspace.
4. Testes de exclusão provam **INV-11**: após `DELETE /v1/meetings/:id`, nenhuma rota retorna a reunião, segmentos, lacunas, notas, resumos, decisões, tarefas ou compartilhamentos.
5. Testes de segurança e logging provam **INV-12**: nem senhas, nem tokens, nem transcrições, nem notas aparecem nos logs da API ou do desktop; reuso de refresh token revogado derruba toda a família de sessões.
6. Testes do desktop (Rust + Vitest) provam **INV-04** (zero requisições à API quando desconectado), fila offline→online idempotente e fluxo completo de entrar, criar workspace, sincronizar histórico e compartilhar uma reunião com um membro.
