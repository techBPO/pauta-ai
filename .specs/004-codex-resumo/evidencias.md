# Evidências da Spec 004 — Resumo estruturado com Codex App Server

Consolidação das entregas automatizadas da [Spec 004](spec.md) e roteiro de validação manual com conta real do ChatGPT (SIWC OSS) no Windows.

## 1. Fatias entregues na `main`

| Fatia | PR | Commit (`main`) | O que entregou |
|---|---|---|---|
| Spec + Plano | #26 | `e239050` | `.specs/004-codex-resumo/spec.md` e `.specs/004-codex-resumo/plan.md` |
| Fatia 1 — Contratos e `@pauta/ai-engine` | #27 | `4a2e99d` | Máquina de estados estendida em `@pauta/shared` (`processing`, `ready`, `ai_processing`, reprocessamento `ready -> processing`); novo pacote `@pauta/ai-engine` com schema JSON estrito (`additionalProperties: false`), templates (`technical`, `commercial`, `management`, `custom` com `createCustomSummaryTemplate`), prompt delimitado com blocos `*_UNTRUSTED` contra prompt injection, validador de fidelidade (INV-05 com `Object.hasOwn`, datas reais UTC e `segmentIds` existentes) e testes `fast-check` |
| Fatia 2 — Backend Rust/Tauri | #28 | `e7f0a23` | Cofre Windows (`Pauta/codex_oauth_credentials` + `MemorySecretStore` + zeroing volátil), fluxo OAuth SIWC OSS (`dynamic_agent_client`, PKCE S256, `rundll32.exe`, callback loopback `/auth/callback`, validação criptográfica RS256 via JWKS com `ring`, `iss` exato, `aud`/`azp` OIDC Core §3.1.3.7, `exp`/`nbf`, `nonce` e refresh automático), runner `codex app-server` isolado (`CODEX_HOME` temporário vazio, variáveis `OPENAI_*`/`CODEX_*`/`AZURE_OPENAI*`/`ACCESS_TOKEN` removidas, `sandbox: "read-only"`, `approvalPolicy: "never"`, ferramentas desabilitadas, recusa ativa de pedidos de ferramenta, tratamento 403/429), migration SQLite v3 (`PRAGMA user_version = 3`, `ON DELETE CASCADE`, `recover_interrupted` para `processing`), comandos IPC e 7 testes offline com stub Node + `proptest` |
| Fatia 3 — Desktop UI | #29 | `d6c6749` | Seção Codex nos Ajustes seguindo diretrizes SIWC OSS da OpenAI (**Continue with ChatGPT**, aviso pós-primeiro-login *"You're using your ChatGPT plan"* dispensável, aviso explícito INV-04 de texto-apenas/nunca áudio, badge **Using ChatGPT plan**, link **Manage usage**, desconexão), anotações manuais com debounce + retentativa segura na captura ativa e no detalhe, `SummaryPanel` (seletor de templates + editor personalizado, **Gerar resumo / Reprocessar**, revisão **Confirmar / Descartar** e edição inline, chips de evidência clicáveis destacando/rolando o segmento em `TranscriptFeed`, banners 403/429 com **Manage usage** como ação principal preservando transcrição e notas) e 6 novos testes em `App.test.tsx` |

## 2. Verificação automatizada (`pnpm verify`)

Comando único na raiz do repositório (100% offline, sem nenhuma chamada à API real da OpenAI):

```bash
pnpm verify
```

Resultado consolidado na `main` (e nos 3 jobs do GitHub Actions: `verify (ubuntu-latest)`, `verify (windows-latest)` e `desktop smoke (windows)`):
- **Biome:** 60 arquivos verificados, 0 erros, 0 avisos.
- **Typecheck (`turbo run typecheck`):** 4/4 pacotes (`@pauta/shared`, `@pauta/transcription`, `@pauta/ai-engine`, `@pauta/desktop`).
- **Vitest (raiz):** 9 suítes, 53 testes passando (`scripts/cargo-targets.test.mjs`: 4; `@pauta/shared`: 11; `@pauta/transcription`: 15; `@pauta/ai-engine`: 5 com `fast-check` para INV-05 e delimitação de prompt; `@pauta/desktop`: 18 com Testing Library cobrindo Spec 002, Spec 003 e 6 cenários da Spec 004 — SIWC OSS, INV-04, notas manuais, revisão + clique em evidência INV-05, erros 429/403, corrida de troca de reunião e retentativa de nota com preservação de `captureError`).
- **Cargo test (`apps/desktop/src-tauri`):** 136 testes passando no Windows e 1 ignorado (microfone físico), incluindo 7 testes em `tests/codex.rs` (PKCE + RS256 JWKS + `aud`/`azp`/`iss`/`nonce`, `proptest` INV-05 e spoofing de emissor, mock `codex app-server` com bloqueio de ferramenta, 403/429 e INV-12), 16 testes em `tests/storage.rs` (migration v3, `recover_interrupted` para `processing`, `ON DELETE CASCADE`) e 7 testes em `tests/state_machine.rs` (64 pares + `proptest` INV-06).
- **Cargo clippy (`--all-targets -- -D warnings`) e `cargo fmt --check`:** 0 erros, 0 avisos.

## 3. Invariantes atualizadas

Atualizado em [`docs/invariantes.md`](../../docs/invariantes.md):
- **INV-04** (`aberta`, parcial desktop 002 + STT 003 + Codex 004): além do isolamento STT local vs Deepgram (002/003), o Codex só é conectado via SIWC OSS e só recebe texto da transcrição/notas mediante clique explícito do usuário (nunca áudio), coberto em Rust e na UI (`App.test.tsx`); mantida `aberta` até existir property test dedicado de autorização de envio à nuvem e cobertura dos fluxos remotos nos marcos 005–008.
- **INV-05** (`aberta`, parcial estrutural e referencial — Spec 004): schema estrito, rejeição de `segmentIds` inventados ou vazios e datas reais `AAAA-MM-DD`/`null` cobertos por `fast-check` (`@pauta/ai-engine`), `proptest` (`tests/codex.rs`) e revisão obrigatória (`pending_review`) na UI (`App.test.tsx`); mantida `aberta` até existir verificação automática de fidelidade factual contra o conteúdo textual dos segmentos.
- **INV-06** (`testada`): cobertura estendida para `processing`, `ready` e `ai_processing` em TS (`fast-check`) e Rust (`proptest`, 64 pares).
- **INV-11** (`aberta`, parcial desktop 002 + 004): adicionada verificação de `ON DELETE CASCADE` em notas, resumos, decisões e tarefas no SQLite (`tests/storage.rs`); falta cobrir índices/caches remotos nos marcos 005–006.
- **INV-12** (`aberta`, parcial desktop 002 + 003 + 004): adicionada verificação de que tokens OAuth do Codex e transcrições nunca aparecem em logs (`tests/codex.rs`), com armazenamento exclusivo no cofre do Windows e zeroing volátil (`secrets.rs`, `oauth.rs`); falta cobrir API/worker nos marcos 005–007.

## 4. Validação manual com conta real do ChatGPT (Windows)

Para validar o fluxo ponta a ponta no Windows com uma assinatura ChatGPT elegível e o CLI `@openai/codex` instalado:

1. Compilar o binário desktop:
   ```bash
   cargo build --manifest-path apps/desktop/src-tauri/Cargo.toml
   ```
2. Iniciar o front-end e abrir o aplicativo:
   - Em um terminal: `pnpm --filter @pauta/desktop dev`
   - Abrir `apps/desktop/src-tauri/target/debug/pauta-desktop.exe`
3. Em **Ajustes → Resumo estruturado (Codex / ChatGPT)**:
   - Clicar em **Continue with ChatGPT**, concluir o login oficial da OpenAI no navegador e confirmar o retorno em `http://127.0.0.1:1455/auth/callback`.
   - Confirmar a exibição única do aviso *"You're using your ChatGPT plan"* (com botão **Entendi**), o indicador **Using ChatGPT plan** e o link **Manage usage**.
   - Confirmar que a credencial está salva no **Gerenciador de Credenciais do Windows** sob `Pauta/codex_oauth_credentials` e que `~/.codex/auth.json` não foi lido.
4. Abrir uma reunião transcrita (ou gravar uma nova reunião de teste):
   - Adicionar uma anotação manual e confirmar o salvamento local.
   - Escolher um template (`Técnica`, `Comercial`, `Gestão` ou criar um `Personalizado`) e clicar em **Gerar resumo**.
   - Confirmar que o resumo, tópicos, decisões, tarefas e perguntas em aberto aparecem no painel; clicar em um chip **Evidência** para verificar o destaque e a rolagem até o segmento correspondente na transcrição.
   - Editar/confirmar uma tarefa, descartar uma decisão e reabrir a reunião para confirmar persistência em SQLite.
