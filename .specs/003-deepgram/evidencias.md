# Evidências da Spec 003 — Deepgram Nova-3

Consolidação das entregas automatizadas da [Spec 003](spec.md) e roteiro de validação manual com chave real da Deepgram no Windows.

## 1. Fatias entregues na `main`

| Fatia | PR | Commit (`main`) | O que entregou |
|---|---|---|---|
| Spec + Plano | #21 | `b551cf5` | `.specs/003-deepgram/spec.md` e `.specs/003-deepgram/plan.md` |
| Fatia 1 — Contratos | #22 | `452614f` | `SttProvider`, `DeepgramRegion`, `CaptureGapKind::network_drop`, `sttProvider`/`billableDurationMs` em `@pauta/shared`; `DeepgramConfig`, `buildDeepgramListenUrl` (`mip_opt_out=true`, `diarize_model=latest`, `recoveryRate ≤ 1.2`), `assertCloudProviderAllowed` e `fast-check` em `@pauta/transcription` |
| Fatia 2 — Backend Rust/Tauri | #23 | `02f0feb` | Cofre Windows (`WindowsCredentialStore` via Credential Manager/DPAPI + `MemorySecretStore` + zeroing de memória), migration SQLite v2 (`PRAGMA user_version = 2`), cliente WebSocket Deepgram Nova-3 (`AudioInterleaver`, `ReconnectBuffer` limitado emitindo `network_drop`, `TranscriptAssembler` monotônico com `confirmed_frontier_ms`, `KeepAlive` 5s, `CloseStream` + `Metadata` obrigatório, fail-fast 400–404, `billable_duration_ms`), comandos IPC e 10 testes simulados + `proptest` |
| Fatia 3 — Desktop UI | #24 | `feb4666` | Escolha Local vs Deepgram no onboarding (Passo 3) e nos Ajustes, aviso explícito de envio à nuvem (`mip_opt_out=true`), cadastro/substituição/remoção de API key em campo `password` sem reexibição, seletor de região (`EUA`/`UE`), diarização, parciais em tempo real, indicador `Reconectando à Deepgram…`, `speakerId`, `network_drop` (banner + inline) e `Duração faturável` no detalhe |

## 2. Verificação automatizada (`pnpm verify`)

Comando único na raiz do repositório (100% offline, sem nenhuma chamada à API real da Deepgram):

```bash
pnpm verify
```

Resultado consolidado na `main` (e nos 3 jobs do GitHub Actions: `verify (ubuntu-latest)`, `verify (windows-latest)` e `desktop smoke (windows)`):
- **Biome:** 52 arquivos verificados, 0 erros, 0 avisos.
- **Typecheck (`turbo run typecheck`):** 3/3 pacotes (`@pauta/shared`, `@pauta/transcription`, `@pauta/desktop`).
- **Vitest (raiz):** 8 suítes, 42 testes passando (`scripts/cargo-targets.test.mjs`: 4; `@pauta/shared`: 11; `@pauta/transcription`: 15 com `fast-check` para Deepgram/INV-04/INV-12; `@pauta/desktop`: 12 com Testing Library cobrindo onboarding Deepgram, Ajustes, bloqueio sem API key, isolamento local INV-04, parciais/finais, `speakerId`, reconexão, `network_drop` INV-03 e duração faturável).
- **Cargo test (`apps/desktop/src-tauri`):** 127 testes passando no Windows e 1 ignorado (microfone físico), incluindo 10 testes em `tests/deepgram.rs` contra servidor WebSocket local simulado + `proptest` (INV-02, INV-03, validação estrita de endpoint sem userinfo), 2 testes em `src/secrets.rs` e 14 testes em `tests/storage.rs` (incluindo migração real v1 → v2 com `PRAGMA foreign_key_check`).
- **Cargo clippy (`--all-targets -- -D warnings`) e `cargo fmt --check`:** 0 erros, 0 avisos.

## 3. Invariantes atualizadas

Atualizado em [`docs/invariantes.md`](../../docs/invariantes.md):
- **INV-02** (`testada`): adicionada cobertura `proptest` do montador de streaming Deepgram entre reconexões (`tests/deepgram.rs`).
- **INV-03** (`testada`): adicionada cobertura de lacuna `network_drop` em estouro de buffer, fronteira com canal silencioso (`proptest`) e exibição na UI.
- **INV-04** (`aberta`, parcial desktop 002 + STT 003): coberta para STT local vs nuvem (sem fallback silencioso); resta cobrir Codex na Spec 004.
- **INV-12** (`aberta`, parcial desktop 002 + 003): adicionada cobertura de proteção da API key no cofre do Windows, redação no `Debug`, zeroing de memória e não exibição no DOM; resta cobrir API/worker nos marcos 005–007.

## 4. Validação manual com chave real da Deepgram (Windows)

Para validar o streaming real em hardware no Windows:

1. Compilar o binário desktop:
   ```bash
   cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml
   ```
2. Iniciar o front-end e abrir o aplicativo:
   - Em um terminal: `pnpm --filter @pauta/desktop dev`
   - Abrir `apps/desktop/src-tauri/target/debug/pauta-desktop.exe`
3. Em **Ajustes** (ou no Passo 3 do onboarding):
   - Selecionar **Nuvem (Deepgram Nova-3)**, escolher a região (`EUA` ou `UE`), opcionalmente ativar **Diarização** e salvar sua API key.
   - Confirmar que a chave fica salva no **Gerenciador de Credenciais do Windows** sob `Pauta/deepgram_api_key` e não aparece em `pauta.sqlite3` nem na UI.
4. Gravar uma reunião de teste falando no microfone e tocando áudio no sistema:
   - Confirmar parciais em itálico substituídos por finais em pt-BR separados em `Você` e `Remoto` (com `Falante N` se diarização ativa).
   - Opcionalmente desconectar o Wi-Fi por 5–10 s e reconectar para validar o indicador `Reconectando à Deepgram…` e retomada sem perder finais.
   - Encerrar e confirmar no detalhe da reunião o badge `Deepgram Nova-3` e a **Duração faturável**.
