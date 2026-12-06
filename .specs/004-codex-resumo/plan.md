# Plano de execução — Spec 004 (Resumo com Codex App Server)

Divisão da [Spec 004](spec.md) em 4 fatias verticais pequenas contra `main`.

## Fatia 1 — Contratos e validação (`packages/shared` e `packages/ai-engine`)
- **Arquivos:** `packages/shared/src/meeting.ts`, `packages/shared/src/state-machine.ts`, `packages/shared/src/state-machine.test.ts`, `packages/ai-engine/package.json`, `packages/ai-engine/tsconfig.json`, `packages/ai-engine/src/schema.ts`, `packages/ai-engine/src/validator.ts`, `packages/ai-engine/src/templates.ts`, `packages/ai-engine/src/index.ts`, `packages/ai-engine/src/validator.test.ts`.
- **Escopo:**
  - Estender máquina de estados em `@pauta/shared` com `processing`, `ready` e `failed(ai_processing)` (**INV-06**).
  - Criar `@pauta/ai-engine` com schema JSON estrito (`additionalProperties: false`), templates (`technical`, `commercial`, `management`, `custom`), construtor de prompt seguro com delimitação de dados não confiáveis, validador de schema e fidelidade (**INV-05**) + property tests (`fast-check`).

## Fatia 2 — Cofre OAuth SIWC OSS, SQLite v3 e cliente `codex app-server` (`apps/desktop/src-tauri`)
- **Arquivos:** `apps/desktop/src-tauri/src/state/mod.rs`, `src/secrets.rs`, `src/storage/mod.rs`, `src/ai/mod.rs`, `src/ai/oauth.rs`, `src/ai/codex.rs`, `src/commands.rs`, `tests/state_machine.rs`, `tests/storage.rs`, `tests/codex.rs`.
- **Escopo:**
  - Estender máquina de estados Rust (`processing`, `ready`, `ai_processing`) alinhada ao TS (**INV-06**).
  - Estender `secrets.rs` para tokens OAuth do Codex (DPAPI / Credential Manager + `MemorySecretStore` + zeroing — **INV-12**).
  - Implementar PKCE S256 / SIWC OSS (`oauth.rs`) e cliente stdio JSON-RPC do `codex app-server` (`codex.rs`) com sandbox `read-only`, `approvalPolicy: "never"`, ferramentas desabilitadas, validação estrita de schema/fidelidade (**INV-05**) e tratamento de 403/429.
  - Migration SQLite v3 (`PRAGMA user_version = 3`): `meeting_notes`, `summary_templates`, `summary_versions`, `summary_decisions`, `summary_action_items` e novos status em `meetings` (com `ON DELETE CASCADE` para **INV-11**).
  - Comandos IPC e testes automatizados contra stub local de `codex app-server` + `proptest` (Windows e Linux CI).

## Fatia 3 — Interface desktop (`apps/desktop/src`)
- **Arquivos:** `apps/desktop/src/lib/backend.ts`, `src/lib/format.ts`, `src/components/SettingsDialog.tsx`, `src/components/ActiveCaptureView.tsx`, `src/components/MeetingDetailView.tsx`, `src/components/SummaryPanel.tsx`, `src/App.tsx`, `src/App.test.tsx`.
- **Escopo:**
  - Fluxo **Continue with ChatGPT**, aviso *"You're using your ChatGPT plan"*, indicador **Using ChatGPT plan** e link **Manage usage** nos Ajustes.
  - Editor de anotações manuais na captura ativa e no detalhe.
  - Painel de resumo com seleção de template, botão **Gerar resumo** / **Reprocessar**, revisão de decisões/tarefas (`Confirmar` / `Descartar`), chips de evidência clicáveis ligados à transcrição e tratamento visual de erros 403/429.
  - Testes de UI cobrindo **INV-04**, **INV-05**, revisão e preservação da transcrição.

## Fatia 4 — Invariantes e evidências
- **Arquivos:** `docs/invariantes.md`, `.specs/004-codex-resumo/evidencias.md`.
- **Escopo:** promover **INV-04** e **INV-05** para `testada` em `docs/invariantes.md` e consolidar evidências automatizadas + roteiro manual com login real do ChatGPT.
