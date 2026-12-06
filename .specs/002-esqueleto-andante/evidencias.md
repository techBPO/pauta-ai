# Evidências da Spec 002 — Esqueleto andante

Consolidação das entregas automatizadas da [Spec 002](spec.md) e roteiro dos testes manuais em hardware real no Windows.

## 1. Fatias entregues na `main`

| Fatia | PR | Commit (`main`) | O que entregou |
|---|---|---|---|
| Spec + Design System | #14, #15 | `ff8020d`, `285b3d9` | `.specs/002-esqueleto-andante/spec.md` e `docs/DESIGN.md` (17 tokens WCAG AA claro/escuro) |
| Fatia 0 — Infra | #16 | `2a82247` | Monorepo `pnpm` + Turborepo + Biome + Vitest + `pnpm verify` + CI (`ubuntu-latest`, `windows-latest`, `desktop smoke`) |
| Fatia 1 — Contratos | #17 | `bacd11d` | `@pauta/shared` (INV-06, UUIDv7 Web Crypto, logger seguro INV-12) e `@pauta/transcription` (INV-01, INV-02) |
| Fatia 2 — Backend Rust/Tauri | #18 | `41d790d` | `apps/desktop/src-tauri`: captura WASAPI, modelo `small` com `VerifiedModelGuard` (SHA-256 sem TOCTOU), deduplicação, VAD, SQLite com `secure_delete`, comandos IPC e janela `pill` |
| Fatia 3 — Desktop UI | #19 | `5a6348e` | `apps/desktop/src`: React 19 + Vite + Tailwind v4 + Geist offline, onboarding 3 passos, sidebar fixa, captura ativa Light/Dark com alerta INV-03 (banner + inline), pill `#/pill` e detalhe da reunião |

## 2. Verificação automatizada (`pnpm verify`)

Comando único na raiz do repositório:

```bash
pnpm verify
```

Resultado consolidado na `main` (e nos 3 jobs do GitHub Actions: `verify (ubuntu-latest)`, `verify (windows-latest)` e `desktop smoke (windows)`):
- **Biome:** 50 arquivos verificados, 0 erros, 0 avisos.
- **Typecheck (`turbo run typecheck`):** 3/3 pacotes (`@pauta/shared`, `@pauta/transcription`, `@pauta/desktop`).
- **Vitest (TS + UI):** 7 suítes, 31 testes passando (`fast-check` para INV-01, INV-02, INV-06, INV-12; Testing Library para onboarding/SHA-256, INV-03 banner/inline/pill, restauração de sessão ativa, tema do sistema e erros de ação).
- **Cargo test (`apps/desktop/src-tauri`):** 113 testes passando no Windows (0 falhas; 1 ignorado por exigir microfone físico), incluindo `proptest` para INV-01, INV-02, INV-03, INV-06, INV-13 e INV-14.
- **Build desktop (`pnpm --filter @pauta/desktop build` + `cargo check`):** verde no Windows, com fontes Geist empacotadas localmente (sem CDN externo).

## 3. Invariantes promovidas

Atualizado em [`docs/invariantes.md`](../../docs/invariantes.md):
- Promovidas para `testada`: **INV-01**, **INV-02**, **INV-03**, **INV-06**, **INV-13** e **INV-14**.
- Cobertura parcial registrada (aguardando marcos 003–007): **INV-04**, **INV-11** e **INV-12**.

## 4. Testes manuais pendentes no Windows (hardware real)

Os itens abaixo exigem execução interativa no Windows com periféricos reais e `whisper-cli.exe` presente em `%LOCALAPPDATA%\app.pauta.desktop\whisper\whisper-cli.exe` (ou caminho configurado):

1. **Fluxo ponta a ponta 100% offline (critérios 2, 3 e 5 da spec):**
   - Compilar o binário desktop com `cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml`, iniciar o front-end com `pnpm --filter @pauta/desktop dev` e abrir `apps/desktop/src-tauri/target/debug/pauta-desktop.exe`.
   - Concluir o onboarding (consentimento → microfone físico com medidor reagindo → download + verificação SHA-256 do `small`).
   - Desconectar a internet, gravar falando no microfone e tocando áudio no sistema, pausar, retomar e encerrar.
   - Fechar completamente o app, reabrir e confirmar reunião + segmentos + timestamps intactos e `%LOCALAPPDATA%\app.pauta.desktop\tmp-audio\` vazio.
2. **Fone Bluetooth (pendência da Spec 001 / critério 6):**
   - Conectar e desconectar um fone Bluetooth durante a gravação; confirmar que o app não trava, registra a lacuna no banner, na linha do tempo e na pill (`#/pill`), e preserva os segmentos anteriores.
3. **Suspensão e retomada do Windows (pendência da Spec 001 / critério 6):**
   - Suspender o PC durante uma gravação e retomar; confirmar recuperação sem corromper o SQLite nem perder segmentos já salvos.
4. **Chamada de vídeo aberta (pendência da Spec 001 / critério 6):**
   - Repetir uma gravação de 5 minutos com uma chamada de vídeo aberta (Meet/Zoom/Teams) e registrar uso de CPU e latência percebida.

*(Os resultados dessas 4 medições manuais podem ser acrescentados aqui assim que executados pelo mantenedor.)*
