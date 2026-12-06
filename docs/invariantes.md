# Invariantes

Regras que o Pauta nunca pode quebrar. Cada uma tem um status:
- `aberta`: identificada, ainda sem cobertura completa no produto.
- `testada`: coberta por property test (e teste de UI/integração quando a regra inclui comportamento visível).
- `provada`: verificada por modelo formal (TLA+, Kani etc.).
- `quebrada`: existe contraexemplo, com issue aberta.

`testada (spike)` quer dizer que o property test cobre o código de um spike da Spec 001, não o produto. A invariante passa a `testada` quando o teste for portado para o código do marco que a implementa.

A lista abaixo começou como semente tirada do PRD; cada marco acrescenta as invariantes implícitas que descobre.

| ID | Invariante | Origem | Status | Cobertura |
|---|---|---|---|---|
| INV-01 | Segmentos finais não se sobrepõem nem se duplicam depois da deduplicação das janelas do Whisper | PRD §4 | testada | TS (`fast-check`): [`packages/transcription/src/dedup.test.ts`](../packages/transcription/src/dedup.test.ts); Rust (`proptest`): [`apps/desktop/src-tauri/tests/dedup.rs`](../apps/desktop/src-tauri/tests/dedup.rs) |
| INV-02 | Os timestamps de cada stream são monotônicos; `startMs ≤ endMs` | PRD §4 | testada | TS (`fast-check`): [`packages/transcription/src/timestamps.test.ts`](../packages/transcription/src/timestamps.test.ts); Rust (`proptest`): [`apps/desktop/src-tauri/tests/timeline.rs`](../apps/desktop/src-tauri/tests/timeline.rs) |
| INV-03 | Nenhum frame de áudio é perdido em silêncio: toda lacuna é registrada e mostrada | PRD §4, §9 | testada | Registro (`proptest`): [`apps/desktop/src-tauri/tests/timeline.rs`](../apps/desktop/src-tauri/tests/timeline.rs); persistência na sessão (integração): [`apps/desktop/src-tauri/tests/session.rs`](../apps/desktop/src-tauri/tests/session.rs); exibição na UI (banner, linha do tempo e pill): [`apps/desktop/src/App.test.tsx`](../apps/desktop/src/App.test.tsx) |
| INV-04 | Nada vai para a nuvem (STT ou IA) sem uma escolha explícita do usuário | PRD §4, §5 | aberta | parcial (desktop 002): download do modelo `small` só após clique explícito, fontes empacotadas offline e CSP sem CDN externo (`apps/desktop/src-tauri/tauri.conf.json`); falta cobrir Deepgram (003) e Codex (004) |
| INV-05 | A saída do Codex sempre valida contra o schema; campo ausente na transcrição fica nulo, nunca inventado | PRD §5 | aberta | — |
| INV-06 | As transições de `Meeting.status` seguem só o grafo definido; `failed` guarda a etapa | PRD §7 | testada | TS (`fast-check`): [`packages/shared/src/state-machine.test.ts`](../packages/shared/src/state-machine.test.ts); Rust (`proptest`): [`apps/desktop/src-tauri/tests/state_machine.rs`](../apps/desktop/src-tauri/tests/state_machine.rs) |
| INV-07 | Consultas, buscas vetoriais, chat e MCP nunca devolvem dados de outro tenant ou de reunião privada sem autorização | PRD §5, §7 | aberta | — |
| INV-08 | Reentregar o mesmo evento nunca cria uma segunda ação externa intencional (idempotência por evento/regra/ação/item) | PRD §6 | aberta | — |
| INV-09 | Nenhuma ação externa é executada sem uma aprovação válida para a versão atual do payload | PRD §6 | aberta | — |
| INV-10 | O grafo de regras de automação não gera ciclos de eventos | PRD §6 | aberta | — |
| INV-11 | Excluir uma reunião remove o conteúdo, os índices e os caches; nenhuma consulta posterior o devolve | PRD §5, §8 | aberta | parcial (desktop 002): exclusão permanente no SQLite com `secure_delete` e remoção obrigatória do áudio temporário em [`apps/desktop/src-tauri/tests/storage.rs`](../apps/desktop/src-tauri/tests/storage.rs) e [`apps/desktop/src-tauri/src/commands.rs`](../apps/desktop/src-tauri/src/commands.rs); falta cobrir índices/caches remotos nos marcos 005–006 |
| INV-12 | Transcrições, notas e credenciais nunca aparecem em logs | PRD §6, §8 | aberta | parcial (desktop 002): coberta no desktop em [`packages/shared/src/logger.test.ts`](../packages/shared/src/logger.test.ts), [`apps/desktop/src-tauri/tests/logging.rs`](../apps/desktop/src-tauri/tests/logging.rs) e [`apps/desktop/src/App.test.tsx`](../apps/desktop/src/App.test.tsx); falta cobrir API e worker nos marcos 005–007 |
| INV-13 | Uma reunião só transita para `transcribed` sem nenhuma falha de captura, transcrição, persistência ou descarte de áudio temporário | Spec 002 (Fatia 2) | testada | `proptest`: [`apps/desktop/src-tauri/src/session.rs`](../apps/desktop/src-tauri/src/session.rs) (`transcribed_so_sem_nenhuma_falha`) e [`apps/desktop/src-tauri/src/capture/temp.rs`](../apps/desktop/src-tauri/src/capture/temp.rs) (`descartado_se_e_somente_se_a_pasta_saiu_do_disco`); integração e retry: [`apps/desktop/src-tauri/tests/session.rs`](../apps/desktop/src-tauri/tests/session.rs) e [`apps/desktop/src-tauri/src/commands.rs`](../apps/desktop/src-tauri/src/commands.rs) |
| INV-14 | O modelo Whisper local é verificado por SHA-256 a cada abertura, sobre o mesmo handle travado contra escrita/substituição no Windows (sem janela TOCTOU) | Spec 002 (Fatia 2) | testada | Rust (`proptest` + teste de lock no Windows): [`apps/desktop/src-tauri/tests/model.rs`](../apps/desktop/src-tauri/tests/model.rs) |
