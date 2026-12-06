# Spike S3: Deepgram streaming

> **Estado: executado contra a Deepgram real em 2026-12-05.** R3.1, R3.2 e R3.3 (a, b e o opcional c) rodaram com `mip_opt_out=true`, endpoint padrão, áudio sintético (diálogo TTS de 270 s). Resultados na seção "Resultados reais". A cobrança exata fica para conferir no painel: a chave usada não tem os escopos `usage:read`/`billing:read`.

Spec: [`.specs/001-spikes/spec.md`](../../.specs/001-spikes/spec.md), seção S3 (R3.1–R3.3).

## Resultado em uma linha

**GO.** Na Deepgram real, o Nova-3 pt-BR transcreveu o diálogo sintético com **WER de 5,0%** (mono e multicanal), finais em p50 de 206–284 ms, e a reconexão com 2 quedas não perdeu nem duplicou nenhum final (WER 5,4%, 0 lacunas, 0 violações da INV-02; ~1,1–1,3 s sem conexão por queda). No simulado, cada palavra de referência saiu exatamente uma vez (145/145 e 291/291). Pela tabela de preços vigente, custa **US$ 0,46/h por canal** (pay-as-you-go); mic + sistema em multicanal com diarização sai **US$ 1,16/h**.

## Objetivo

- **R3.1** transmitir a amostra via WebSocket (Nova-3, pt-BR) e coletar parciais e finais;
- **R3.2** derrubar a conexão no meio, reconectar com backoff, medir e reportar a lacuna; critério: **reconexão sem perder os segmentos já finalizados**;
- **R3.3** testar diarização e multicanal (microfone e sistema em canais separados) e confirmar como isso é cobrado;
- critério de custo: custo por hora calculado a partir da documentação vigente, com a data da consulta.

## Documentação consultada (2026-12-05)

| Assunto | Fonte |
|---|---|
| Endpoint, parâmetros e mensagens do streaming | https://developers.deepgram.com/reference/speech-to-text/listen-streaming |
| Modelos e idiomas (Nova-3 aceita `pt`, `pt-BR`, `pt-PT` no monolíngue) | https://developers.deepgram.com/docs/models-languages-overview |
| Modelo Nova-3 de português melhorado (batch e streaming) | https://developers.deepgram.com/changelog/2026/5/13 e https://developers.deepgram.com/changelog/2026/9/24 |
| Parciais / `interim_results` | https://developers.deepgram.com/docs/interim-results |
| `endpointing` e `speech_final` | https://developers.deepgram.com/docs/endpointing |
| `utterance_end_ms` (exige `interim_results=true`, 1000–5000 ms) | https://developers.deepgram.com/docs/utterance-end |
| Multicanal (`channel_index = [canal, total]`) | https://developers.deepgram.com/docs/multichannel |
| Diarização (`diarize` obsoleto; streaming usa `diarize_model=latest` → diarizador v1) | https://developers.deepgram.com/docs/diarization |
| `KeepAlive` (sem resposta; 10 s sem áudio nem KeepAlive → `NET-0001`) | https://developers.deepgram.com/docs/audio-keep-alive |
| `Finalize` | https://developers.deepgram.com/docs/finalize |
| `CloseStream` (processa o resto, manda `Metadata` e fecha) | https://developers.deepgram.com/docs/close-stream |
| Erros: `dg-error` e `dg-request-id` no handshake; códigos 1008/1009/1011 | https://developers.deepgram.com/docs/stt-troubleshooting-websocket-data-and-net-errors |
| Reconexão recomendada: bufferizar e reenviar; **no máximo 1,25× o tempo real** | https://developers.deepgram.com/docs/recovering-from-connection-errors-and-timeouts-when-live-streaming-audio |
| Endpoint da UE (`api.eu.deepgram.com`) | https://developers.deepgram.com/reference/custom-endpoints |
| Retenção de dados e `mip_opt_out` | https://developers.deepgram.com/trust-security/your-data e https://developers.deepgram.com/docs/the-deepgram-model-improvement-partnership-program |
| **Preços** | https://deepgram.com/pricing |

O que o cliente usa, com base nessas páginas:

| Item | Valor | Por quê |
|---|---|---|
| URL | `wss://api.deepgram.com/v1/listen` (`--regiao ue` → `wss://api.eu.deepgram.com/v1/listen`) | referência do streaming / endpoints customizados |
| Autenticação | cabeçalho `Authorization: Token <chave>` no handshake | referência do streaming |
| `model` / `language` | `nova-3` / `pt-BR` | Nova-3 monolíngue cobre pt-BR; não precisa do `multi` (mais caro) |
| `encoding` / `sample_rate` / `channels` | `linear16` / `16000` / 1 ou 2 | PCM 16 bits little-endian, canais intercalados |
| `multichannel` | `true` só com `--multicanal` (estéreo mic \| sistema) | sem a flag, um estéreo é mixado para mono no cliente |
| `diarize_model` | `latest` com `--diarizar` | `diarize=true` está obsoleto (ainda funciona e cai no v1); não mandar os dois |
| `interim_results` | `true` (`--sem-interinos` desliga) | parciais para a UI |
| `endpointing` | `300` ms | o padrão documentado é 10 ms, curto demais para fala de reunião |
| `utterance_end_ms` | `1000` | exige `interim_results=true`; o cliente só manda junto com ele |
| `smart_format` | `true` | pontuação e números formatados |
| `mip_opt_out` | **`true` por padrão**; `--participar-mip` tira (entra no programa de melhoria de modelo) | sem retenção do áudio e do texto; ver riscos |
| Pacotes de áudio | 50 ms (20–100 ms com `--quadro-ms`), no ritmo do relógio | tempo real |
| Fim | `{"type":"CloseStream"}`, espera o `Metadata` e o fechamento | `close-stream` |
| Silêncio na conexão | `{"type":"KeepAlive"}` a cada 5 s sem envio | evita o `NET-0001` (10 s) |
| Reenvio depois de queda | até 1,2× o tempo real (`--ritmo-recuperacao`, recusado acima de 1,25 com `--deepgram`) | limite documentado de 1,25× |

Mensagens tratadas: `Results` (`channel_index`, `start`, `duration`, `is_final`, `speech_final`, `from_finalize`, `channel.alternatives[0].transcript/words[]` com `punctuated_word` e `speaker`), `Metadata` (guarda o `request_id`), `UtteranceEnd`, `SpeechStarted`, erros; qualquer outro tipo é contado e ignorado. Erro de handshake 400–404 (parâmetro inválido, chave recusada, sem saldo) não é repetido; 429, 5xx e falhas de rede entram no backoff.

## Preços (consulta em 2026-12-05)

Fonte: https://deepgram.com/pricing (aba Speech-to-Text e FAQ da mesma página). Valores em **USD**; a conversão para BRL, impostos e IOF ficam para o mantenedor (não inventei câmbio).

| Item | Pay-as-you-go | Growth |
|---|---|---|
| Nova-3 **monolíngue**, streaming | **US$ 0,0077/min** | US$ 0,0065/min |
| Nova-3 multilíngue, streaming (não usado: pt-BR tem monolíngue) | US$ 0,0092/min | US$ 0,0078/min |
| Diarização (add-on pago, soma ao preço do modelo) | **US$ 0,0020/min** | US$ 0,0017/min |
| Multicanal | **cada canal é cobrado separadamente** ("um arquivo estéreo de 10 minutos é cobrado como 20 minutos", FAQ) | idem |
| Crédito gratuito | US$ 200, sem cartão | — |
| Plano Growth | — | anual, a partir de US$ 4 mil/ano |
| Concorrência de streaming STT | 150 conexões | 225 conexões |

### Custo por hora de reunião

60 min × preço por minuto × canais. Suposição explícita: com multicanal, a diarização também é cobrada por canal-minuto (a página diz que o canal é cobrado separadamente e que a diarização é add-on por minuto, mas não fala da combinação; conferir no R3.3 pelo painel de uso).

| Configuração | Minutos cobrados por hora | Pay-as-you-go | Growth |
|---|---|---|---|
| 1 canal (mic e sistema mixados) | 60 | **US$ 0,462** | US$ 0,390 |
| 1 canal + diarização | 60 | **US$ 0,582** | US$ 0,492 |
| 2 canais (mic + sistema), multicanal | 120 | **US$ 0,924** | US$ 0,780 |
| 2 canais multicanal + diarização | 120 | **US$ 1,164** | US$ 0,984 |
| Alternativa: 2 conexões, mic sem diarização + sistema com diarização | 60 + 60 | US$ 1,044 | US$ 0,882 |

Leitura: separar mic e sistema dobra o custo; a diarização acrescenta 26%. Como o mic é quase sempre uma pessoa só, diarizar só o canal do sistema (duas conexões mono) economiza ~10% em relação ao multicanal com diarização, ao preço de duas conexões. O crédito de US$ 200 cobre ~430 h em 1 canal ou ~170 h em multicanal com diarização.

### Custo dos testes reais (comandos da seção 4)

Todas as execuções usam o diálogo de **270 s = 4,5 min**. Tarifas pay-as-you-go da tabela acima: transcrição US$ 0,0077 por canal-minuto, diarização US$ 0,0020 por minuto. Supõe-se que o áudio reenviado depois de uma queda é cobrado de novo (a cobrança é por áudio processado); estimei até 0,2 min (12 s) de reenvio para as duas quedas do R3.2, folgado em relação aos 3,8–4,1 s por queda do diálogo no simulado.

| Execução | Canais | Minutos de transcrição | Minutos de diarização | Conta | USD |
|---|---|---|---|---|---|
| R3.1 streaming mono | 1 | 4,5 | – | 4,5 × 0,0077 | 0,0347 |
| R3.2 queda e reconexão (mono, 2 quedas) | 1 | 4,5 + 0,2 de reenvio = 4,7 | – | 4,7 × 0,0077 | 0,0362 |
| R3.3a multicanal | 2 | 2 × 4,5 = 9,0 | – | 9,0 × 0,0077 | 0,0693 |
| R3.3b diarização (mono) | 1 | 4,5 | 4,5 | 4,5 × 0,0077 + 4,5 × 0,0020 | 0,0437 |
| **Subtotal obrigatório** | | **22,7** | **4,5** | 22,7 × 0,0077 + 4,5 × 0,0020 = 0,1748 + 0,0090 | **0,1838** |
| R3.3c multicanal + diarização (opcional) | 2 | 9,0 | 9,0 (por canal, suposição a confirmar) | 9,0 × 0,0077 + 9,0 × 0,0020 | 0,0873 |
| **Total com o opcional** | | **31,7** | **13,5** | 31,7 × 0,0077 + 13,5 × 0,0020 = 0,2441 + 0,0270 | **0,2711** |

Ou seja, **cerca de US$ 0,18 obrigatórios e US$ 0,27 com o opcional**, descontados do crédito gratuito (que, pela spec, também conta como gasto e exige o ok). Sem o reenvio, o obrigatório fica em 22,5 min = US$ 0,1823. Cada execução repetida soma de novo a sua linha.

## Pré-requisitos

- Windows 10/11 ou Linux; Rust via rustup (o `rust-toolchain.toml` fixa 1.99.1). Não precisa de cmake nem NASM (TLS com rustls + ring).
- Para a amostra de fala: Windows com a voz pt-BR "Microsoft Maria Desktop" (System.Speech), como no S2.
- Para os comandos reais: a chave em `DEEPGRAM_API_KEY`, **só depois do ok do mantenedor**.

## Versões fixadas

| Item | Versão |
|---|---|
| Rust | 1.99.1 (`rust-toolchain.toml`) |
| Crates (`Cargo.lock`) | tokio 1.54.1, tokio-tungstenite 0.30.0 (tungstenite 0.30.0, `rustls-tls-webpki-roots`), rustls 0.23.48 (provedor ring 0.17.14), webpki-roots 0.26.11, futures-util 0.3.34, hound 3.5.1, serde 1.0.229, serde_json 1.0.154, anyhow 1.0.105, proptest 1.12.0 (dev); `whisper_ptbr` (crate do S2, por caminho `../002-whisper-ptbr`, só para o WER com a mesma normalização) |
| API | `/v1/listen` (WebSocket), `model=nova-3`, `language=pt-BR` |

Depois do primeiro `cargo build` (que baixa as crates), `cargo build` e `cargo test` funcionam offline.

## Como funciona

```
fonte (WAV no ritmo do relógio) ─► Transmissor (fila até o final confirmado) ─► WebSocket ─► Deepgram/simulado
                                         ▲                                                  │ Results
                                         └──── confirmar(fronteira) ◄── Montador (offset + dedup) ◄──┘
                                                                              │
                         eventos.jsonl (só métricas) ◄─────┘──► transcricao.jsonl (texto; só com --salvar-transcricao)
```

- [`src/reconexao.rs`](src/reconexao.rs): a lógica pura, **sem rede**:
  - `Backoff`: limite = `min(teto, base × fator^n)`, espera sorteada em `[limite/2, limite]` ("equal jitter"); padrão 500 ms, ×2, teto 10 s, 8 tentativas por queda.
  - `Transmissor`: guarda todo quadro produzido até um final cobri-lo. Na queda, o áudio continua sendo produzido (é uma reunião ao vivo) e acumula; na reconexão, o envio recomeça **no primeiro quadro não confirmado** e manda o atraso a até 1,2× o tempo real.
  - `Montador`: o Deepgram recomeça os tempos do zero em cada conexão; o montador soma o offset da conexão (posição do primeiro quadro reenviado). Por canal, a *fronteira* é o fim da última região final (`start + duration`). Num resultado novo, uma palavra só entra se o ponto médio cai na fronteira ou depois; o segmento começa em `max(fronteira, start)`. Resultados de conexão antiga são ignorados. Um final que pula áudio depois da fronteira vira uma *lacuna* registrada. Com multicanal, o reenvio parte da menor fronteira entre os canais.
- [`src/cliente.rs`](src/cliente.rs): tokio + tokio-tungstenite; uma tarefa só, com `select!` entre receber, enviar no relógio, KeepAlive e a queda programada.
- [`src/simulado.rs`](src/simulado.rs): servidor local que imita o `/v1/listen` (detalhes abaixo).
- [`src/protocolo.rs`](src/protocolo.rs): query e mensagens; [`src/audio.rs`](src/audio.rs): WAV e sinal sintético; [`src/avaliacao.rs`](src/avaliacao.rs): conferência contra a referência.

### Privacidade nos logs

A chave só vem de `DEEPGRAM_API_KEY` (nunca de arquivo), vai num cabeçalho marcado como sensível, e o tipo `Chave` mostra `Chave(***)` no `Debug`; nenhuma mensagem de erro inclui a requisição (há teste para isso). O terminal e o log de eventos (`eventos.jsonl`) guardam só métricas: tempos, canal, `final`, conexão e **contagem** de palavras, nunca o texto (INV-12; há teste que confere que nenhuma palavra transcrita aparece no log). O texto só é gravado com `--salvar-transcricao`, em `out/<saída>/transcricao.jsonl`: é um **artefato de avaliação**, fora do Git, para apagar depois de conferir a qualidade. `--mostrar-inicio N` mostra os N primeiros caracteres de cada final no terminal, também sob pedido explícito. O modo simulado confere a reconstrução em memória contra a referência, sem gravar texto.

### Saídas

`out/<saída>/eventos.jsonl` (sempre), uma linha por evento, tempos em ms absolutos do áudio, **sem texto**:

```json
{"tipo":"parcial","canal":0,"startMs":0,"endMs":1300,"final":false,"speechFinal":false,"conexao":1,"palavras":2}
{"tipo":"final","canal":0,"startMs":0,"endMs":2080,"final":true,"speechFinal":true,"conexao":1,"palavras":3}
{"tipo":"duplicado","canal":0,"startMs":29000,"endMs":29590,"final":true,"speechFinal":false,"conexao":2,"palavras":1}
```

`out/<saída>/transcricao.jsonl` (só com `--salvar-transcricao`; apagar depois), um final por linha, com o texto:

```json
{"canal":0,"startMs":2080,"endMs":4370,"final":true,"speechFinal":true,"conexao":1,"texto":"…","palavras":[{"texto":"…","startMs":2110,"endMs":2400,"falante":0}]}
```

`out/<saída>/relatorio.json`: conexões, quedas (motivo, posição do áudio, até onde estava finalizado, tentativas, tempo sem conexão, áudio reenviado, áudio acumulado, tempo até zerar o atraso), contagens (finais, parciais, duplicados descartados, palavras descartadas), lacunas, violações da INV-02, latência do final e do parcial (relógio do áudio na chegada − `endMs`; média, p50, p95, máx.), por canal os finais recebidos (com e sem palavras), o maior salto e o maior atraso da fronteira de confirmação (mostra um canal calado segurando o reenvio), maior fila de reenvio, palavras por falante, `request_id`s, erros e, com `--referencia`, a conferência.

## Comandos (PowerShell ou Git Bash, a partir desta pasta)

### 1. Amostras (nenhum áudio vai para o Git; `data/` está no `.gitignore` local)

```sh
# a) sinal sintético com "palavras" em tempos conhecidos (para provar a reconexão; não é fala)
cargo run --release --bin preparar -- sintetico --saida data/sintetico --duracao 180s --semente 7
#    → data/sintetico/{mono,estereo}.wav e referencia_{mono,estereo}.json (145 e 291 palavras)

# b) diálogo de reunião sintético em pt-BR (texto/dialogo.txt, sem nomes; voz do Windows)
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tts_dialogo.ps1 -Texto texto/dialogo.txt -Saida data/tts/linhas
cargo run --release --bin preparar -- dialogo --linhas data/tts/linhas --saida data/dialogo
#    → data/dialogo/{mic,sistema,estereo,mono}.wav e referencia.json (27 falas, 270 s);
#      estereo.wav = falas de A no canal 0 (mic) e de B no canal 1 (sistema); mono.wav = as duas misturadas

# c) estéreo a partir de dois monos quaisquer (16 kHz, 16 bits)
cargo run --release --bin preparar -- estereo --esquerdo mic.wav --direito sistema.wav --saida data/estereo.wav
```

Conferência da geração (2026-12-05, Windows 11 26100): `data/sintetico/mono.wav` = `49d373b947d293ce866b0b6a848be40c3b50371ef2eee72d5ca1ff43cf1ff301`, `data/sintetico/estereo.wav` = `4126e1a64b15f63cbac37557b83e9a5a134f2a2914c404e86174cca4bb03e250` (determinísticos pela semente); `data/dialogo/estereo.wav` = `2efcd8b1f84db01abb7a6cc9e8c3269aa4e95512354ef605989becb3b7d8138c` e `data/dialogo/mono.wav` = `50ded60257e43888eacf13f97a9b6dc0054087d74ab044f7bda500ce0557cef6` (podem variar com a versão da voz do Windows).

### 2. Testes (sem rede externa)

```sh
cargo test
cargo clippy --all-targets
```

### 3. Modo simulado (o que dá evidência agora; não lê `DEEPGRAM_API_KEY`)

```sh
cargo build --release
# mono, o servidor derruba a conexão com 40 s recebidos e o cliente derruba em 100 s; relógio 10×
./target/release/deepgram_streaming --simulado --entrada data/sintetico/mono.wav --referencia data/sintetico/referencia_mono.json --servidor-derruba-em 40s --derrubar-em 100s --velocidade 10 --saida out/simulado-mono
# estéreo multicanal com diarização, três quedas
./target/release/deepgram_streaming --simulado --multicanal --diarizar --entrada data/sintetico/estereo.wav --referencia data/sintetico/referencia_estereo.json --servidor-derruba-em 30s,45s --derrubar-em 120s --velocidade 10 --saida out/simulado-estereo
# o mesmo fluxo do mono em tempo real (3 min), para medir a lacuna com o backoff padrão
./target/release/deepgram_streaming --simulado --entrada data/sintetico/mono.wav --referencia data/sintetico/referencia_mono.json --servidor-derruba-em 40s --derrubar-em 100s --saida out/simulado-tempo-real
```

### 4. Depois do ok do mantenedor (Deepgram real)

Exporte `DEEPGRAM_API_KEY` só no ambiente do processo (nunca em arquivo do repositório, nunca impressa):

```powershell
# PowerShell 7+
$env:DEEPGRAM_API_KEY = Read-Host -MaskInput "Chave Deepgram"
cargo build --release
```

Para o WER, rode com `--salvar-transcricao` e avalie com o binário `avaliar` (imprime só números, nunca o texto); apague `transcricao.jsonl` depois:

```sh
./target/release/avaliar --transcricao out/r31-streaming/transcricao.jsonl --texto texto/dialogo.txt --referencia data/dialogo/referencia.json
./target/release/avaliar --transcricao out/r32-reconexao/transcricao.jsonl --texto texto/dialogo.txt --referencia data/dialogo/referencia.json --derrubas 60000,150000
rm out/*/transcricao.jsonl
```

O `avaliar` usa a normalização e o WER do S2 (números comparáveis) e dá o WER global e por fala; com `--derrubas`, marca as falas que contêm uma queda, para ver se a reconexão perdeu ou repetiu palavras ali.

Sem a variável, `--deepgram` para com "S3 aguardando chave" e código 2. `--velocidade` não é aceito com `--deepgram` (o envio é sempre em tempo real).

```sh
# R3.1: streaming em tempo real, mono (diálogo de 270 s), parciais e finais
./target/release/deepgram_streaming --deepgram --entrada data/dialogo/mono.wav --referencia data/dialogo/referencia.json --saida out/r31-streaming

# R3.2: queda no meio (o cliente derruba aos 60 s e aos 150 s), reconexão com backoff e reenvio
./target/release/deepgram_streaming --deepgram --entrada data/dialogo/mono.wav --referencia data/dialogo/referencia.json --derrubar-em 60s,150s --saida out/r32-reconexao

# R3.3a: multicanal (mic | sistema), sem diarização
./target/release/deepgram_streaming --deepgram --multicanal --entrada data/dialogo/estereo.wav --referencia data/dialogo/referencia.json --saida out/r33-multicanal

# R3.3b: diarização no áudio misturado (duas "vozes" no mesmo canal)
./target/release/deepgram_streaming --deepgram --diarizar --entrada data/dialogo/mono.wav --referencia data/dialogo/referencia.json --saida out/r33-diarizacao

# R3.3c (opcional): multicanal + diarização, para confirmar no painel como as duas cobranças se somam
./target/release/deepgram_streaming --deepgram --multicanal --diarizar --entrada data/dialogo/estereo.wav --referencia data/dialogo/referencia.json --saida out/r33-multicanal-diarizacao
```

Para conferir a cobrança (R3.3), anote os `requestIds` do `relatorio.json` e veja o uso no console da Deepgram (ou `GET /v1/projects/{project_id}/billing/breakdown` agrupado por `line_item`): minutos cobrados em mono vs. multicanal, e o item da diarização. Todos os comandos acima já mandam `mip_opt_out=true` (padrão). Para avaliar a qualidade em pt-BR, acrescente `--salvar-transcricao` (grava `transcricao.jsonl`; apague depois). Variações úteis: `--regiao ue`, `--quadro-ms 20` ou `100`, `--mostrar-inicio 40`; `--participar-mip` só com decisão explícita do mantenedor.

## Testes e o que cada um prova

| Arquivo | Testes | O que prova |
|---|---|---|
| [`tests/reconexao.rs`](tests/reconexao.rs) | 13 unitários, valores calculados à mão | backoff (dobra, teto, jitter entre metade e limite, sorteio fora do intervalo); transmissor (descarta só o confirmado e já enviado, retoma no primeiro quadro aberto, conta reenviado e acumulado, estéreo); montador (offset somado, palavra repetida na borda descartada, final inteiro duplicado, conexão antiga ignorada, final vazio avança a fronteira, multicanal confirma pelo canal mais atrasado, parcial com offset, lacuna registrada, canal inexistente) |
| [`tests/propriedades.rs`](tests/propriedades.rs) | 2 proptest (512 casos o principal) | **depois de 0–5 quedas em pontos arbitrários, com 1 ou 2 canais, os finais de cada canal são monotônicos (INV-02: `startMs ≤ endMs`, em ordem), sem sobreposição, cada palavra aparece exatamente uma vez e na ordem, os finais emitidos antes de cada queda continuam no começo da saída, e não há lacuna**; o servidor-modelo recomeça os tempos do zero, perde finais não entregues na queda, tem tremor de ±15 ms nos tempos e latência de até 1,5 s. E o backoff fica em `[limite/2, limite] ⊆ [0, teto]`, não decrescente |
| [`tests/simulado.rs`](tests/simulado.rs) | 5 ponta a ponta | sem queda (1 conexão, `CloseStream`, `Metadata`, sem cabeçalho `Authorization` no modo simulado); 3 quedas (2 do servidor, 1 do cliente) sem perder nem duplicar palavra; multicanal + diarização com 2 quedas; handshake 401 com `dg-error`/`dg-request-id`: não repete, a mensagem traz o erro e o request id, **a chave não aparece** em erro nem `Debug`, e o pedido levou `Authorization: Token …`; o log de eventos não contém nenhuma palavra transcrita nem campo de texto (INV-12), e a transcrição só sai no arquivo separado quando pedida |
| [`tests/log_eventos.rs`](tests/log_eventos.rs) | 1 proptest (512 casos) | INV-12: para qualquer sequência de mensagens `Results` (palavras aleatórias com letras e dígitos, parciais e finais, 1 ou 2 canais, quedas com tempos recomeçando do zero), as linhas do log de eventos não têm campo `texto`/`transcript`, `palavras` é uma contagem, e nenhuma palavra gerada aparece no log |
| `src/protocolo.rs`, `src/lib.rs` | 6 unitários | query com os parâmetros documentados (com `mip_opt_out=true` por padrão; sem ele só quando se pede para participar); `utterance_end_ms` só com interinos; decodificação de `Results` (forma dos exemplos de multicanal e diarização), `Metadata`, `UtteranceEnd` e tipo desconhecido; durações (`60s`, `1m30s`, `1500ms`) |

### Vistos falhando antes da implementação

1. Os testes de [`tests/reconexao.rs`](tests/reconexao.rs) e o property test foram escritos contra uma versão ingênua de `reconexao.rs` (sem offset, sem fronteira, sem descarte, backoff constante). Resultado: **11 de 13 unitários falharam** (passaram só `transmissor_estereo_conta_amostras_por_canal` e `transmissor_nao_descarta_quadro_ainda_nao_enviado`, que a versão ingênua já satisfazia por acaso) e o property test principal falhou já no caso mínimo (`palavra c0w0 (canal 0)`: 0 ocorrências, esperado 1). O property test do backoff passou com a versão ingênua (atraso constante = base cabe em `[limite/2, limite]`); os unitários do backoff é que pegam esse erro.
2. Com a implementação completa, **desliguei só o filtro de palavras do montador**: o property test falhou com `palavra c0w0 (canal 0)`: 2 ocorrências, esperado 1, e dois unitários falharam (`montador_soma_o_offset…`: texto `"b x"` em vez de `"x"`; `montador_descarta_final_inteiro…`: final emitido em vez de duplicado). Religado, tudo passa.
3. Mutação no reenvio (retomar do último quadro **enviado** em vez do último **confirmado**): o property test falhou (lacuna registrada: áudio nunca transcrito).
4. Mutação no cliente (não somar o offset da conexão): os 2 testes ponta a ponta com queda falharam (ex.: 52 de 81 palavras perdidas e 24 fora de lugar no multicanal).

5. Revisão (rodada 1): antes da correção, `url_padrao_fica_fora_do_programa_de_melhoria` e `query_padrao_tem_os_parametros_documentados` falharam (a query não tinha `mip_opt_out=true`) e `log_de_eventos_nao_guarda_texto` falhou com "texto transcrito no log de eventos". Depois da correção, passam.

6. Revisão (rodada 2), property test da INV-12: a linha do log foi extraída para a função pública `cliente::linha_evento`. Reproduzi nela a versão antiga (serializa o segmento inteiro) e rodei `tests/log_eventos.rs`: falhou no caso mínimo com `campo de texto: {"tipo":"parcial",…,"texto":"","palavras":[]}`. Com a checagem de campo desligada, falhou pela palavra: `palavra "0a" vazou no log`. Com a versão nova (`LinhaEvento`, só métricas), passa nos 512 casos.

Resultado atual de `cargo test` (2026-12-05):

```
test result: ok. 6 passed; 0 failed   (unitários da lib)
test result: ok. 1 passed; 0 failed   (tests/log_eventos.rs, 512 casos)
test result: ok. 2 passed; 0 failed   (tests/propriedades.rs, 512 casos)
test result: ok. 13 passed; 0 failed  (tests/reconexao.rs)
test result: ok. 5 passed; 0 failed   (tests/simulado.rs)
```

## O servidor simulado

[`src/simulado.rs`](src/simulado.rs) aceita o WebSocket em `127.0.0.1` (porta livre), lê a query (`sample_rate`, `channels`, `multichannel`, `diarize_model`/`diarize`, `interim_results`, `endpointing`) e o cabeçalho `Authorization` (só para o teste conferir que o modo simulado não o manda). Não reconhece fala: detecta "palavras" por energia (blocos de 10 ms acima de um limiar, separadas por ≥ 60 ms de silêncio) e as nomeia pelo nível de pico (`nivel7`), que o sinal sintético usa para codificar cada palavra. Responde como o Deepgram documenta: `Results` com tempos relativos ao início **da conexão**, parciais a cada 500 ms, final com `speech_final=true` depois de `endpointing` de silêncio, final vazio depois de 5 s sem fala, `channel_index = [canal, total]`, `speaker` com diarização, `Finalize`/`CloseStream` finalizando o resto, `Metadata` e fechamento; 10 s sem mensagem → fecha com `1011 NET-0001`; comando desconhecido → `1008 DATA-0000`. Com `--servidor-derruba-em`, solta o socket sem frame de fechamento depois de receber a quantidade pedida de áudio, perdendo os finais ainda não enviados.

**O que o simulado não prova:** qualidade da transcrição em pt-BR, latência real do Deepgram, como ele corta as regiões finais em fala contínua, o que ele manda num canal em silêncio no multicanal, e a cobrança. Isso é o R3.1–R3.3 real.

## Resultados do modo simulado (2026-12-05)

Hardware: AMD Ryzen 5 5500, 24 GB, Windows 11 Pro 26100. Servidor e cliente na mesma máquina (o "tempo sem conexão" não inclui rede real nem TLS).

| Execução | Áudio | Conexões / quedas | Referência: 1× / perdidas / duplicadas / fora | Finais | Duplicados descartados | Lacunas | INV-02 | Maior fila de reenvio |
|---|---|---|---|---|---|---|---|---|
| mono, 10× (`simulado-mono`) | sintético 180 s | 3 / 2 | **145 / 0 / 0 / 0** | 123 | 0 | 0 | 0 violações | 5,9 s |
| estéreo multicanal + diarização, 10× (`simulado-estereo`) | sintético 180 s × 2 canais | 4 / 3 | **291 / 0 / 0 / 0** | 252 | 1 (1 palavra) | 0 | 0 violações | 7,0 s |
| mono, **tempo real** (`simulado-tempo-real`) | sintético 180 s | 3 / 2 | **145 / 0 / 0 / 0** | 123 | 0 | 0 | 0 violações | 4,1 s |
| diálogo TTS multicanal, 10× (`simulado-dialogo`) | fala TTS 270 s × 2 canais | 3 / 2 (cliente, 60 s e 150 s) | (não se aplica: o simulado não reconhece fala) | 69 | 0 | 0 | 0 violações | 18,4 s |

Quedas, em tempo de áudio (nas execuções a 10×, 1 ms de parede = 10 ms de áudio):

| Execução | Queda | Motivo | Áudio na queda | Finalizado até | Tentativas | Sem conexão (parede) | Reenviado | Acumulado na queda | Até zerar o atraso (parede) |
|---|---|---|---|---|---|---|---|---|---|
| mono 10× | 1 | servidor (RST, `os error 10054`) | 40,2 s | 39,1 s | 1 | 254 ms | 1,10 s | 2,55 s | 1,8 s |
| mono 10× | 2 | cliente (`--derrubar-em 100s`) | 100,0 s | 99,9 s | 1 | 455 ms | 0 s | 4,70 s | 2,3 s |
| estéreo 10× | 1 | servidor | 30,0 s | 29,0 s | 1 | 253 ms | 1,00 s | 2,55 s | 1,8 s |
| estéreo 10× | 2 | servidor | 74,1 s | 73,7 s | 1 | 451 ms | 0,40 s | 4,50 s | 2,4 s |
| estéreo 10× | 3 | cliente | 120,0 s | 119,6 s | 1 | 395 ms | 0,30 s | 4,10 s | 2,2 s |
| diálogo 10× | 1 | cliente | 60,1 s | 56,1 s | 1 | 267 ms | 3,80 s | 2,85 s | 3,3 s |
| diálogo 10× | 2 | cliente | 150,2 s | 145,9 s | 1 | 456 ms | 4,10 s | 4,75 s | 4,4 s |
| **tempo real** | 1 | servidor (RST) | 40,0 s | 39,1 s | 1 | **265 ms** | 0,95 s | 0,25 s | 5,7 s |
| **tempo real** | 2 | cliente (`--derrubar-em 100s`) | 100,0 s | 99,9 s | 1 | **451 ms** | 0,10 s | 0,50 s | 2,7 s |

Leitura:
- **Critério do R3.2 atendido no simulado**: nenhum final já emitido foi perdido ou repetido, em nenhuma execução; as palavras que estavam em trânsito na queda (finais não entregues) foram reenviadas e saíram uma vez só. O único descarte (estéreo, queda 1) foi uma palavra reconhecida de novo na borda do reenvio, como previsto.
- O tempo sem conexão é o backoff (equal jitter entre 250 e 500 ms na primeira tentativa) mais o handshake local. O atraso acumulado é esse tempo mais o que estava enviado e não confirmado; a 1,2× o tempo real, cada segundo de atraso leva 5 s de áudio para ser zerado.
- **Multicanal com um canal calado segura o reenvio**: no diálogo, cada canal fica em silêncio enquanto o outro fala; a fronteira do canal calado só avança com finais vazios (a cada 5 s no simulado), e o reenvio parte da menor fronteira: 3,8–4,1 s reenviados por queda e fila de até 18,4 s. Não há perda nem duplicata (a deduplicação é por canal), mas o reenvio custa mais e atrasa mais. Como o Deepgram trata canal em silêncio é uma das coisas a observar no R3.3; se segurar, `Finalize` periódico ou uma conexão por canal resolvem.
- Em tempo real, a lacuna medida foi de 265 e 451 ms sem conexão por queda (backoff de 250–500 ms + handshake local), 0,1–0,95 s de áudio reenviado e 2,7–5,7 s até zerar o atraso (coerente com 1,2×: 1,2 s de atraso ÷ 0,2 = 6 s). A latência do final foi p50 33 ms, p95 57 ms, máx. 924 ms (o máximo é o final logo depois da queda). Isso mede o servidor simulado na mesma máquina, não o Deepgram; nas execuções a 10× a latência (p50 ~150 ms, p95 ~3,7 s em tempo de áudio) é inflada pelo relógio acelerado.

## Riscos

- **Retenção de dados e treino.** Na API, o padrão da Deepgram é incluir o áudio e as transcrições no programa de melhoria de modelo. **Este cliente manda `mip_opt_out=true` por padrão**: o dado da requisição fica retido só pelo tempo de processar (ainda ficam metadados e logs de uso). Participar exige `--participar-mip`. A página de dados não fala de diferença de preço; a do programa lista benefícios de participar. Confirmar no console (Usage > Logs mostra `mip_opt_out: true`) durante os testes reais.
- **Região.** O padrão é `api.deepgram.com` (EUA). Existe endpoint da UE (`api.eu.deepgram.com`, mesmas chaves). Não há endpoint no Brasil; transcrição de reunião sai do país (LGPD: transferência internacional precisa estar na política de privacidade).
- **Custo dobra com multicanal** e a diarização soma 26%; a combinação multicanal + diarização precisa ser confirmada no painel (R3.3c). O crédito gratuito conta como gasto (spec).
- **Ritmo de reenvio limitado a 1,25×**: uma queda longa acumula atraso que demora a zerar (1 s de atraso ≈ 5 s de áudio a 1,2×). Quedas de minutos deixariam a transcrição ao vivo muito atrás; o produto precisa de um teto de fila e de um modo "terminar depois da reunião".
- **Multicanal com canal calado** (acima): reenvio maior e fila maior; observar no R3.3.
- **Diarização em pt-BR**: o streaming usa o diarizador v1; a documentação não lista restrição de idioma, mas também não mostra exemplo em português. A amostra do spike tem a mesma voz TTS nas duas falas (B com tom mais grave e 10% mais lenta via SSML; cruzamentos por zero: 678/s em A, 625/s em B), então o acerto da diarização na amostra tende a ser **pior** que com pessoas reais. Para uma medida melhor, usar gravações próprias de duas pessoas (nunca reunião com terceiros) ou o FLEURS pt_br (CC BY 4.0, vários falantes) do S2.
- **Provedor TLS**: o rustls 0.23.48 marcou o provedor ring como obsoleto (sem troca de chaves pós-quântica); o aws-lc-rs exige cmake/NASM no Windows. Para o spike, ring basta; decidir no produto.
- **Recusa definitiva**: 400–404 no handshake não é repetido (chave errada, parâmetro inválido, sem saldo); 429 entra no backoff, mas sem respeitar um eventual `Retry-After` (não documentado para o streaming).
- **Concorrência**: 150 streams simultâneos no pay-as-you-go por projeto; cada reunião em multicanal usa 1, em duas conexões usa 2.

## Resultados reais (2026-12-05)

Data: 2026-12-05 · Hardware: Ryzen 5 5500, Windows 11, rede doméstica no Brasil · Região: endpoint padrão (`api.deepgram.com`) · `mip_opt_out`: `true` · Áudio: `data/dialogo` (diálogo TTS pt-BR de 270 s, 464 palavras de referência), envio em tempo real.

| Execução | Conexões / quedas | Finais | Parciais | Latência do final p50 / p95 (ms) | Latência do parcial p50 / p95 (ms) | Tempo sem conexão (ms) | Reenviado (s) | Perdidos / duplicados | Lacunas · INV-02 | WER (S/D/I) |
|---|---|---|---|---|---|---|---|---|---|---|
| R3.1 streaming mono | 1 / 0 | 75 | 231 | 258 / 1758 | 215 / 244 | – | – | 0 / 0 | 0 · 0 | **5,0%** (12/2/9) |
| R3.2 queda e reconexão (60 s e 150 s) | 3 / 2 | 74 | 238 | 252 / 3852 | 207 / 3932 | 1047 e 1282 | 3,65 + 1,05 e 3,90 + 1,30 | 0 / 0 | 0 · 0 | **5,4%** (12/3/10)¹ |
| R3.3a multicanal (mic \| sistema) | 1 / 0 | 76 | 508 | 206 / 2020 | 156 / 191 | – | – | 0 / 0 | 0 · 0 | **5,0%** (12/3/8) |
| R3.3b diarização (mono) | 1 / 0 | 75 | 231 | 278 / 1773 | 217 / 245 | – | – | 0 / 0 | 0 · 0 | acerto da diarização: **100%** das falas |
| R3.3c multicanal + diarização | 1 / 0 | 76 | 508 | 284 / 2092 | 215 / 248 | – | – | 0 / 0 | 0 · 0 | diarização 100% |

¹ O WER do R3.2 veio de uma segunda execução idêntica (`out/r32b-reconexao`), porque a transcrição da primeira foi apagada antes da avaliação; os números de conexão das duas coincidem (1093 e 1302 ms sem conexão na segunda). Das duas falas que contêm uma queda, uma ficou com WER 0% e a outra com 10%. A recuperação (fila de reenvio zerada) levou 23–26 s em cada queda, por causa do teto de 1,2× o tempo real.

**Observações**
- **Reconexão:** critério da spec atendido. Nenhum final já emitido foi perdido ou duplicado (0 descartes necessários), e o offset de tempo da nova conexão foi aplicado sem violar a INV-02.
- **Canal em silêncio no multicanal:** a Deepgram manda finais vazios no canal sem fala (38 de 80 no canal 0 e 48 de 82 no canal 1), o que mantém a fronteira de confirmação andando nos dois canais. O risco do simulado (um canal em silêncio segurando o reenvio) fica menor na prática; o maior atraso da fronteira foi de 7,2 s.
- **Diarização:** com as duas falas na mesma voz sintética (tom e ritmo diferentes), a atribuição bateu em 100% das falas, mas isso não diz muito sobre vozes reais.
- **Qualidade:** os erros são substituições pontuais e inserções curtas; nenhuma fala sumiu. O WER da voz sintética é otimista.

| Cobrança | Minutos esperados | Valor esperado (USD) | Observado |
|---|---|---|---|
| R3.1 (mono) | 4,5 | 0,035 | a conferir no painel |
| R3.2 (duas execuções, com reenvio) | 2 × ~4,7 | 0,072 | a conferir no painel |
| R3.3a (multicanal) | 9,0 | 0,069 | a conferir no painel |
| R3.3b (diarização) | 4,5 + 4,5 | 0,044 | a conferir no painel |
| R3.3c (multicanal + diarização) | 9,0 + 9,0 | 0,087 | a conferir no painel |
| **Total** | | **~0,31** | |

A chave usada tem escopo de membro; `GET /v1/projects/{id}/usage` e `/billing/breakdown` responderam `INSUFFICIENT_PERMISSIONS`. A confirmação de como multicanal e diarização são cobrados fica para o painel (Usage) da conta.

## Pendências

- Conferir no painel da Deepgram (Usage) os minutos e o valor cobrados, e se a diarização no multicanal é cobrada por canal.
- Decidir a região padrão para o produto (issue #4) e manter `mip_opt_out=true` como padrão também lá.
- Repetir com vozes reais (gravação própria, sem terceiros) para medir diarização e WER fora da voz sintética.
- Registrar a INV-02 aplicada aos finais do Deepgram em [`docs/invariantes.md`](../../docs/invariantes.md) apontando para `tests/propriedades.rs` (fora da fronteira desta fatia; fica para a consolidação).
