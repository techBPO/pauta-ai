# Plano de execução — Spec 002 (Esqueleto andante)

Divisão da [Spec 002](spec.md) em fatias verticais pequenas, cada uma em seu próprio PR contra `main`, com fronteiras de arquivos claras. Conforme [`AGENTS.md`](../../AGENTS.md), arquivos de CI e verificação entram em PR exclusivo de infraestrutura (Fatia 0), nunca misturados com código de produto.

---

## Fatia 0 — Monorepo, `pnpm verify` e CI (PR próprio de infra)

**Objetivo:** estabelecer a base mínima do workspace TypeScript + Rust, o comando agregador `pnpm verify` e o workflow de CI no GitHub Actions.

**Fronteira de arquivos:**
- `.specs/002-esqueleto-andante/plan.md`
- `package.json`, `pnpm-workspace.yaml`, `pnpm-lock.yaml`
- `turbo.json`, `biome.json`, `tsconfig.base.json`, `vitest.workspace.ts` (ou configuração Vitest na raiz)
- `scripts/verify.mjs` (orquestrador multiplataforma do `pnpm verify`: Biome, typecheck, Vitest e `cargo test`)
- `.github/workflows/ci.yml` (executa `pnpm verify` em Linux e Windows; prepara job de smoke/build do `apps/desktop` no Windows assim que `apps/desktop` existir)

**Critério de pronto:**
- `pnpm verify` roda localmente e no CI com saída limpa e código 0.
- Nenhum código de produto nesta fatia.

---

## Fatia 1 — Contratos compartilhados e máquina de estados (`packages/shared` e `packages/transcription`)

**Objetivo:** entregar os contratos de dados, a máquina de estados de `Meeting.status` (INV-06), a interface `TranscriptionProvider`, o modelo de eventos de lacuna (INV-03) e o logger seguro sem vazamento de transcrições/credenciais (INV-12).

**Fronteira de arquivos:**
- `packages/shared/**` (tipos `Meeting`, `MeetingStatus`, `TranscriptSegment`, `CaptureGap`, máquina de estados com transições validadas, IDs locais ULID/UUIDv7, logger seguro)
- `packages/transcription/**` (interface `TranscriptionProvider`, contratos de configuração local e utilitários puros de deduplicação/validação de timestamps)
- `pnpm-lock.yaml` (quando houver adição/atualização de dependências dos pacotes)

**Testes obrigatórios (vermelho antes de verde):**
- Property test (`fast-check`) da máquina de estados de `Meeting.status` (**INV-06**): nenhuma transição inválida aceita; `failed` sempre guarda a etapa.
- Property test (`fast-check`) de monotonicidade e `startMs ≤ endMs` (**INV-02**) e deduplicação por palavra sem sobreposição (**INV-01**).
- Testes unitários do logger seguro (**INV-12**): campos de transcrição/notas/credenciais são redigidos ou rejeitados.

---

## Fatia 2 — Backend desktop Tauri/Rust: Captura WASAPI + Whisper.cpp + SQLite (`apps/desktop/src-tauri`)

**Objetivo:** portar S1 e S2 para código de produto em Rust dentro do shell Tauri v2, com persistência SQLite local, comandos IPC tipados e janela secundária da pill flutuante (`always-on-top`).

**Fronteira de arquivos:**
- `Cargo.toml` (workspace Rust na raiz ou em `apps/desktop/src-tauri/Cargo.toml`)
- `apps/desktop/src-tauri/**`
  - `capture/`: WASAPI microfone + loopback 16 kHz mono alinhado por QPC, listagem de dispositivos + medidor de nível, pausa/retomada, detecção e emissão de lacunas (**INV-02**, **INV-03**), descarte de áudio temporário.
  - `stt/`: download do modelo `small` com progresso + verificação SHA-256, motor Whisper.cpp local incremental com deduplicação por palavra (**INV-01**), VAD e modo "processar ao encerrar".
  - `storage/`: SQLite local (migrations idempotentes, reuniões, segmentos, lacunas, recuperação pós-crash, exclusão permanente).
  - `commands.rs` e `main.rs` / `lib.rs`: comandos Tauri, eventos em tempo real para a UI, bandeja do sistema (ícone dinâmico) e janela da pill flutuante `always-on-top`.

**Testes obrigatórios (`cargo test` com `proptest`):**
- Property tests de **INV-01**, **INV-02** e **INV-03** no código de produto Rust.
- Testes de persistência SQLite (criar, gravar segmentos/lacunas, reabrir banco, recuperar sessão interrompida, excluir removendo tudo) e teste garantindo zero texto de transcrição em logs (**INV-12**).

---

## Fatia 3 — Interface desktop React + Tailwind + Arc UI free (`apps/desktop/src`)

**Objetivo:** implementar a UI completa do marco 002 fiel ao [`docs/DESIGN.md`](../../docs/DESIGN.md) e ao design aprovado, conectada aos comandos e eventos do Tauri.

**Fronteira de arquivos:**
- `apps/desktop/package.json`, `apps/desktop/vite.config.ts`, `apps/desktop/tsconfig.json`, `apps/desktop/index.html`
- `apps/desktop/src/**`
  - Tokens CSS claro/escuro seguindo o Windows (`DESIGN.md`), tipografia Geist + Geist Mono, componentes **free** do Arc UI (`@uiarc`) / shadcn/ui.
  - Onboarding (wizard 3 passos: Consentimento → Microfone + nível → Download `small` + SHA-256 + retry).
  - Shell com sidebar fixa (`260px`) + lista de reuniões + estado vazio + Ajustes.
  - Captura ativa (Light/Dark, barra de controles, banner + marcador inline de lacuna **INV-03**, feed linear `Você` vs `Remoto`, estados `draft`, `recording`, `paused`, `finalizing`, `failed`).
  - Pill flutuante `always-on-top` (Gravando, Pausada, Lacuna).
  - Detalhe da reunião (título editável inline, metadados, resumo de lacunas, copiar + toast fora do texto, excluir com confirmação).

**Testes obrigatórios (Vitest + Testing Library):**
- Teste de UI confirmando que **toda lacuna emitida pelo backend aparece visível na tela** (fecha **INV-03**).
- Testes dos fluxos críticos: bloqueio do onboarding sem consentimento, bloqueio em checksum inválido, estados da captura e recuperação de reunião após reinício.

---

## Fatia 4 — Validação ponta a ponta no Windows e promoção de invariantes

**Objetivo:** fechar os critérios de aceite da Spec 002 e as pendências carregadas da Spec 001.

**Fronteira de arquivos:**
- `docs/invariantes.md` (promover INV-01, INV-02, INV-03, INV-06 e INV-12 para `testada` apontando para os testes de produto)
- `.specs/002-esqueleto-andante/evidencias.md` (registro dos testes manuais no Windows: offline após download, fone Bluetooth, suspensão/retomada e medição de CPU/latência com chamada de vídeo aberta)
