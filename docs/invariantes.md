# Invariantes

Regras que o Pauta nunca pode quebrar. Cada uma tem um status:
- `aberta`: identificada, ainda sem cobertura.
- `testada`: coberta por property test.
- `provada`: verificada por modelo formal (TLA+, Kani etc.).
- `quebrada`: existe contraexemplo, com issue aberta.

`testada (spike)` quer dizer que o property test cobre o código de um spike da Spec 001, não o produto. A invariante passa a `testada` quando o teste for portado para o código do marco que a implementa.

A lista abaixo é a semente tirada do PRD. Os marcos acrescentam as invariantes que encontrarem.

| ID | Invariante | Origem | Status | Cobertura |
|---|---|---|---|---|
| INV-01 | Segmentos finais não se sobrepõem nem se duplicam depois da deduplicação das janelas do Whisper | PRD §4 | aberta | parcial: sem sobreposição e cada fala inteira uma vez, com deduplicação por palavra ([`spikes/002-whisper-ptbr/tests/dedup.rs`](../spikes/002-whisper-ptbr/tests/dedup.rs)); fragmentos repetidos na deduplicação por segmento ainda podem sobrar |
| INV-02 | Os timestamps de cada stream são monotônicos; `startMs ≤ endMs` | PRD §4 | testada (spike) | captura: [`spikes/001-captura-wasapi/tests/propriedades.rs`](../spikes/001-captura-wasapi/tests/propriedades.rs); finais da Deepgram após reconexões: [`spikes/003-deepgram-streaming/tests/propriedades.rs`](../spikes/003-deepgram-streaming/tests/propriedades.rs) |
| INV-03 | Nenhum frame de áudio é perdido em silêncio: toda lacuna é registrada e mostrada | PRD §4, §9 | aberta | parcial: o registro de toda lacuna, inclusive com `TIMESTAMP_ERROR` e descontinuidade combinados, é testado em [`spikes/001-captura-wasapi/tests/propriedades.rs`](../spikes/001-captura-wasapi/tests/propriedades.rs); falta a parte "mostrada" (UI) |
| INV-04 | Nada vai para a nuvem (STT ou IA) sem uma escolha explícita do usuário | PRD §4, §5 | aberta | — |
| INV-05 | A saída do Codex sempre valida contra o schema; campo ausente na transcrição fica nulo, nunca inventado | PRD §5 | aberta | — |
| INV-06 | As transições de `Meeting.status` seguem só o grafo definido; `failed` guarda a etapa | PRD §7 | aberta | — |
| INV-07 | Consultas, buscas vetoriais, chat e MCP nunca devolvem dados de outro tenant ou de reunião privada sem autorização | PRD §5, §7 | aberta | — |
| INV-08 | Reentregar o mesmo evento nunca cria uma segunda ação externa intencional (idempotência por evento/regra/ação/item) | PRD §6 | aberta | — |
| INV-09 | Nenhuma ação externa é executada sem uma aprovação válida para a versão atual do payload | PRD §6 | aberta | — |
| INV-10 | O grafo de regras de automação não gera ciclos de eventos | PRD §6 | aberta | — |
| INV-11 | Excluir uma reunião remove o conteúdo, os índices e os caches; nenhuma consulta posterior o devolve | PRD §5, §8 | aberta | — |
| INV-12 | Transcrições, notas e credenciais nunca aparecem em logs | PRD §6, §8 | aberta | parcial: o log de eventos do cliente Deepgram não contém texto transcrito ([`spikes/003-deepgram-streaming/tests/log_eventos.rs`](../spikes/003-deepgram-streaming/tests/log_eventos.rs)); falta cobrir o produto inteiro |
