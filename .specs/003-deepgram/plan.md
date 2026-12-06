# Plano de execução — Spec 003 (Deepgram Nova-3)

Divisão da [Spec 003](spec.md) em 4 fatias verticais pequenas contra `main`.

## Fatia 1 — Contratos compartilhados (`packages/shared` e `packages/transcription`)
- **Arquivos:** `packages/shared/src/meeting.ts`, `packages/shared/src/index.ts`, `packages/transcription/src/provider.ts`, `packages/transcription/src/index.ts`, testes unitários e `fast-check`.
- **Escopo:** adicionar `SttProvider` (`"local_whisper" | "deepgram"`), `DeepgramRegion` (`"us" | "eu"`), `CaptureGapKind` (`"network_drop"`), `sttProvider` e `billableDurationMs` em `Meeting`, e contrato `DeepgramConfig` com `mipOptOut: true` por padrão.

## Fatia 2 — Cofre de credenciais e cliente Deepgram streaming (`apps/desktop/src-tauri`)
- **Arquivos:** `apps/desktop/src-tauri/Cargo.toml`, `Cargo.lock`, `src/secrets.rs`, `src/stt/deepgram.rs`, `src/stt/mod.rs`, `src/storage/mod.rs`, `src/session.rs`, `src/commands.rs`, `tests/deepgram.rs` e `tests/storage.rs`.
- **Escopo:**
  - Cofre de credenciais Windows (DPAPI / Credential Manager) + mock em memória para testes; zero chave em SQLite ou logs (**INV-12**).
  - Migration SQLite v2 (`stt_provider`, `billable_duration_ms`).
  - Cliente WebSocket Deepgram Nova-3 portado do S3 (multicanal 2ch, `mip_opt_out=true`, `KeepAlive` 5s, `CloseStream`, backoff + reenvio ≤ 1,2×, lacunas `network_drop` INV-03, contabilização de duração faturável).
  - Comandos IPC para salvar/remover API key, escolher provedor/região/diarização e iniciar captura com o provedor selecionado sem fallback silencioso (**INV-04**).
  - Testes automatizados contra servidor WebSocket local simulado + `proptest` de monotonicidade e reconexão (compilando e passando no Windows e no Ubuntu CI).

## Fatia 3 — Interface desktop (`apps/desktop/src`)
- **Arquivos:** `apps/desktop/src/lib/backend.ts`, `src/lib/format.ts`, `src/components/OnboardingWizard.tsx`, `src/components/SettingsDialog.tsx`, `src/components/ActiveCaptureView.tsx`, `src/components/MeetingDetailView.tsx`, `src/components/TranscriptFeed.tsx`, `src/App.tsx`, `src/App.test.tsx`.
- **Escopo:** escolha Local vs Deepgram no onboarding (Passo 3) e nos Ajustes, cadastro/remoção segura de API key, seletor de região (`us`/`eu`), diarização opcional, exibição de parciais + reconexão + `network_drop` + `speakerId` + duração faturável, e testes de UI cobrindo **INV-04** e **INV-03**.

## Fatia 4 — Invariantes e evidências
- **Arquivos:** `docs/invariantes.md`, `.specs/003-deepgram/evidencias.md`.
- **Escopo:** atualizar cobertura de **INV-04** (STT local vs nuvem) e consolidar evidências e roteiro de validação manual com chave real.
