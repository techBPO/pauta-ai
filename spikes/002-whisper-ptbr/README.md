# Spike S2: Whisper.cpp em português

Spec: [`.specs/001-spikes/spec.md`](../../.specs/001-spikes/spec.md), seção S2 (R2.1–R2.3).

## Objetivo

Saber se o Whisper.cpp transcreve pt-BR localmente, no hardware alvo, rápido e bem o bastante para tempo real, e como fica a transcrição incremental por janelas com sobreposição.

- **R2.1** transcrever uma amostra pública em pt-BR com os modelos base, small e turbo;
- **R2.2** janelas incrementais com sobreposição e deduplicação (respeitando a INV-01);
- **R2.3** medir RTF, CPU, RAM e WER contra uma transcrição de referência.

## Resultado em uma linha

**GO para tempo real com o `small`**: RTF 0,21 na CPU (0,09 na GPU) e WER de 5,3% no FLEURS. Em janelas incrementais de 30 s com 5 s de sobreposição e deduplicação por palavra, o WER fica em 6,9% (FLEURS) e 0,4% (TTS), processando cada janela em 29% do tempo real. O `turbo` só fica abaixo de 0,5 na GPU.

## Hardware e data das medições

- Data: 2026-12-05.
- CPU AMD Ryzen 5 5500 (6 núcleos, 12 threads), 24 GB de RAM.
- GPU NVIDIA GeForce GTX 1650, 4 GB, driver 610.74.
- Windows 11 Pro (build 26100).
- Máquina sem outra carga pesada durante as medições. Uma execução por combinação (sem repetição; ver pendências).

## Versões fixadas

| Item | Versão | SHA-256 |
|---|---|---|
| whisper.cpp, binário CPU x64 | release [`b5907`](https://github.com/ggml-org/whisper.cpp/releases/tag/b5907) (2026-11-20; `whisper-cli --version` = 1.9.6), `whisper-bin-x64.zip` | `ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b` |
| whisper.cpp, binário CUDA | mesma release, `whisper-bin-win-cuda-12.4.0-x64.zip` (traz `cudart64_12.dll` e cuBLAS) | `34f872ce724ca1ff0a4afca481853e5ee74250f8cb22153e499f953562846039` |
| `ggml-base.bin` | HF `ggerganov/whisper.cpp`, commit `5359861c739e955e79d9a303bcbc70fb988958b1` | `60ed5bc3dd14eea856493d334349b405782ddcaf0028d4b5df4088345fba2efe` |
| `ggml-small.bin` | idem | `1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b` |
| `ggml-large-v3-turbo.bin` (f16) | idem | `1fc70f774d38eb169993ac391eea357ef47c88757ef72ee5943879b7e8e2bc69` |
| `ggml-large-v3-turbo-q5_0.bin` | idem | `394221709cd5ad1f40c46e6031ca61bce88931e6e088c188294c6d5a55ffa7e2` |
| FLEURS `pt_br/test.tsv` | HF `google/fleurs`, commit `70bb2e84b976b7e960aa89f1c648e09c59f894dd` | `4a7b8ae8ce07c355dcd2cf087a6486c7c3ab931d751b9a9218a9ee0cd798964b` |
| FLEURS `pt_br/audio/test.tar.gz` | idem | `968d1b68a90132ca1f044f664866418b0db0351a93601a671d5637016da4f49b` |
| Rust | 1.99.1 (`rust-toolchain.toml`) | — |
| Crates (`Cargo.lock`) | anyhow 1.0.105, hound 3.5.1, serde 1.0.229, serde_json 1.0.154, sysinfo 0.40.5, proptest 1.12.0 (dev) | — |

A tag `v1.9.6` saiu sem binários anexos; a `b5907` é a build oficial mais recente com binários Windows. Os hashes estão fixados em [`scripts/baixar.py`](scripts/baixar.py), que recusa qualquer arquivo diferente.

Amostras geradas (para conferir a reprodução): `data/fleurs/amostra.wav` = `15bb0d2931e59eba71f1ace37d58204f68180fd690bac8bab48790076df54467`; `data/tts/reuniao_sintetica.wav` = `bec5433da2f8340c362d533a97ae5b94ccdd941af8064765c6bb915cbcecdafd` (o do TTS pode variar com a versão da voz do Windows).

## Amostras e referência

Nenhum áudio de reunião com terceiros foi usado. Áudio, modelos e binários ficam fora do Git (`.gitignore` local: `bin/`, `models/`, `data/`, `out/`, `target/`).

1. **FLEURS pt-BR** (`google/fleurs`, config `pt_br`, split `test`, licença **CC BY 4.0**). [`scripts/preparar_fleurs.py`](scripts/preparar_fleurs.py) percorre o `test.tsv` em ordem, pega a primeira gravação de cada frase e concatena 21 trechos com 0,5 s de silêncio entre eles: **302,0 s**, 565 palavras na referência (coluna de transcrição bruta). Fala lida de frases da Wikipédia, com nomes próprios e números: mais difícil que uma reunião em vocabulário, mais fácil em acústica (sem sobreposição de falantes, sem ruído de chamada).
2. **TTS sintético**: texto de reunião escrito para o spike ([`texto/reuniao_sintetica.txt`](texto/reuniao_sintetica.txt), sem nomes de pessoas), lido pela voz "Microsoft Maria Desktop" (System.Speech) direto em 16 kHz mono por [`scripts/tts.ps1`](scripts/tts.ps1): **283,1 s**, 558 palavras. **O WER do TTS é otimista**: voz limpa, ritmo constante, sem hesitação nem ruído. Serve para ver vocabulário de reunião e regressões, não a qualidade real.

## WER

Implementado em [`src/wer.rs`](src/wer.rs) (distância de edição entre palavras, S + D + I sobre N) e [`src/normalizar.rs`](src/normalizar.rs). A normalização vale igual para referência e hipótese: minúsculas; acentos mantidos; pontuação e hífen viram separadores; números em algarismos viram cardinais por extenso (`19` → `dezenove`, `1.500` → `mil e quinhentos`, `80%` → `oitenta por cento`); gênero dos numerais unificado no masculino (`duas` → `dois`, `uma` → `um`, `duzentas` → `duzentos`) e `quatorze` → `catorze`. Efeito colateral conhecido: o artigo "uma" também vira "um". Os testes unitários usam exemplos calculados à mão.

## Comandos (PowerShell ou Git Bash, a partir desta pasta)

Pré-requisitos: Windows 10/11 x64, Python 3.10+ (só biblioteca padrão), Rust via rustup (o `rust-toolchain.toml` fixa 1.99.1), voz pt-BR "Microsoft Maria" instalada (para o TTS), ~3,5 GB livres. Para o backend CUDA: GPU NVIDIA com driver que suporte CUDA 12.4. Não precisa de cmake: os binários são os oficiais.

```sh
# 1. Downloads com SHA-256 conferido (binários CPU e CUDA, 4 modelos, FLEURS pt_br test)
python -I scripts/baixar.py
#    ou só uma parte: python -I scripts/baixar.py cpu base small fleurs-tsv fleurs-audio

# 2. Amostras
python -I scripts/preparar_fleurs.py
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tts.ps1 -Texto texto/reuniao_sintetica.txt -Saida data/tts/reuniao_sintetica.wav

# 3. Testes (unitários + property tests da INV-01)
cargo test

# 4. Benchmark da transcrição completa (tabela em Markdown no stdout; detalhes em out/bench/)
cargo build --release
./target/release/bench --modelos base,small,turbo,turbo-q5_0 --backends cpu,cuda --amostras fleurs,tts --threads 6

# 5. Janelas incrementais (resumo no stdout; por janela em out/incremental/<nome>/resumo.json)
./target/release/janelas_incrementais --modelo small --backend cpu --amostra fleurs --janela 30000 --sobreposicao 5000 --guarda 0 --granularidade palavra
```

Os parâmetros do whisper-cli são os padrões da release (beam search 5, best-of 5, temperatura 0 com fallback), mais `-l pt -t 6 -oj`. Argumentos extras vão depois de `--` (ex.: `-- -bs 1`).

### Como RAM, CPU e VRAM são medidas

[`src/medicao.rs`](src/medicao.rs) inicia o `whisper-cli` como processo filho e o amostra a cada 100 ms com `sysinfo`:
- **RAM pico**: maior working set visto;
- **CPU média**: tempo de CPU acumulado do processo (usuário + kernel) ÷ tempo de parede, em núcleos lógicos e em % da máquina (12 threads);
- **VRAM** (só CUDA): maior `memory.used` do `nvidia-smi` durante a execução menos o valor de antes (aproximação, inclui outros processos);
- **RTF (parede)**: tempo de parede do processo inteiro (inclui carregar o modelo) ÷ duração do áudio. **RTF (sem carga)**: `total time − load time` que o próprio whisper.cpp imprime, ÷ duração. O app carregaria o modelo uma vez só.

## Resultados: transcrição completa (R2.1, R2.3)

Comando: o do passo 4. Áudio inteiro numa chamada, idioma `pt`, 6 threads.

| Amostra | Modelo | Backend | RTF (parede) | RTF (sem carga) | RAM pico (MB) | CPU média (núcleos / % máquina) | VRAM (MB) | WER |
|---|---|---|---|---|---|---|---|---|
| FLEURS | base | CPU | 0,085 | 0,084 | 429 | 5,5 / 46% | – | 10,6% |
| FLEURS | small | CPU | **0,210** | 0,201 | 898 | 5,7 / 47% | – | **5,3%** |
| FLEURS | turbo (f16) | CPU | 0,774 | 0,747 | 1961 | 5,7 / 48% | – | 7,3% |
| FLEURS | turbo q5_0 | CPU | 0,883 | 0,873 | 957 | 5,8 / 49% | – | 6,2% |
| FLEURS | base | CUDA | 0,048 | 0,043 | 532 | 1,3 / 10% | 431 | 10,8% |
| FLEURS | small | CUDA | **0,089** | 0,086 | 519 | 1,1 / 9% | 893 | **5,5%** |
| FLEURS | turbo (f16) | CUDA | 0,346 | 0,339 | 536 | 0,9 / 8% | 1723 | 8,1% |
| FLEURS | turbo q5_0 | CUDA | 0,204 | 0,201 | 786 | 1,1 / 9% | 925 | 9,4% |
| TTS | base | CPU | 0,068 | 0,067 | 427 | 6,0 / 50% | – | 1,4% |
| TTS | small | CPU | 0,216 | 0,215 | 894 | 5,9 / 49% | – | 0,9% |
| TTS | turbo (f16) | CPU | 0,652 | 0,646 | 1957 | 5,9 / 49% | – | 0,2% |
| TTS | turbo q5_0 | CPU | 0,704 | 0,702 | 956 | 5,9 / 49% | – | 0,2% |
| TTS | base | CUDA | 0,042 | 0,040 | 527 | 1,4 / 12% | 426 | 1,4% |
| TTS | small | CUDA | 0,093 | 0,090 | 528 | 1,2 / 10% | 892 | 0,9% |
| TTS | turbo (f16) | CUDA | 0,287 | 0,279 | 535 | 1,0 / 8% | 1937 | 2,7% |
| TTS | turbo q5_0 | CUDA | 0,118 | 0,115 | 512 | 1,1 / 10% | 921 | 0,2% |

Observações:
- O binário CUDA oficial roda na GTX 1650 (Turing, 4 GB) sem compilar nada; o log sugere uma build com `CMAKE_CUDA_ARCHITECTURES` específica para ganhar mais. Todos os modelos couberam na VRAM.
- No FLEURS, os erros do `small` são quase todos nomes próprios e grafia (`Dunlap` → `d onlet`, `rúgbi` → `rugby`, `hóquei` → `rock`, `blogues` → `blogs`, `alcateias` → `alcatéias`, `mm` → `milímetros`); não há trechos perdidos.
- Os maiores WER do turbo vêm de **trechos pulados**: no TTS em CUDA o turbo f16 omitiu uma frase inteira ("Ninguém assumiu essa tarefa ainda, então ela fica em aberto…", 14 deleções), e no FLEURS o turbo q5_0 em CUDA teve 31 deleções. É uma falha conhecida do Whisper (pular segmento) e é o risco principal de qualidade.
- O turbo q5_0 é mais lento que o f16 na CPU (desquantizar custa mais que a banda economizada nesse processador), mas mais rápido na GPU de 4 GB.

## Resultados: janelas incrementais (R2.2)

Harness: [`src/bin/janelas_incrementais.rs`](src/bin/janelas_incrementais.rs). Corta o áudio em janelas WAV, transcreve cada uma com o `whisper-cli` (saída JSON com tempos), converte para tempo absoluto e passa pelo `Deduplicador` ([`src/dedup.rs`](src/dedup.rs)). Cada janela é um processo novo, então a "parede" inclui carregar o modelo; o "processamento" é o que o app pagaria com o modelo carregado. "Fração do tempo real" = processamento médio ÷ passo (janela − sobreposição): abaixo de 1 o harness acompanha o áudio. `--granularidade palavra` passa `-ml 1 -sow` (um segmento por palavra, com tempo por palavra). A "concatenação ingênua" junta todas as janelas sem deduplicar, só para comparação.

| Amostra | Modelo | Backend | Janela / sobreposição (s) | Granularidade | Janelas | Processamento médio / máx (ms) | Parede média (ms) | Fração do tempo real | WER incremental | WER sem deduplicar |
|---|---|---|---|---|---|---|---|---|---|---|
| FLEURS | small | CPU | 10 / 2 | palavra | 38 | 3201 / 7225 | 3802 | 0,40 | 15,6% (S27 D54 I7) | 32,4% |
| FLEURS | small | CPU | 20 / 4 | segmento | 19 | 3845 / 6260 | 4451 | 0,24 | 18,2% (S24 D63 I16) | 30,4% |
| FLEURS | small | CPU | 20 / 4 | palavra | 19 | 4192 / 7001 | 4788 | 0,26 | 15,0% (S25 D57 I3) | 30,4% |
| FLEURS | small | CPU | **30 / 5** | **palavra** | 12 | 7331 / 8147 | 7961 | **0,29** | **6,9%** (S25 D4 I10) | 18,9% |
| FLEURS | turbo q5_0 | CUDA | 20 / 4 | segmento | 19 | 2660 / 2877 | 3698 | 0,17 | 18,8% (S19 D37 I50) | 28,3% |
| FLEURS | turbo q5_0 | CUDA | 20 / 4 | palavra | 19 | 2634 / 2801 | 3648 | 0,16 | 7,4% (S19 D18 I5) | 28,3% |
| TTS | small | CPU | 10 / 2 | palavra | 36 | 3146 / 3731 | 3755 | 0,39 | 4,3% (S3 D8 I13) | 28,3% |
| TTS | small | CPU | 20 / 4 | segmento | 18 | 4435 / 6835 | 5057 | 0,28 | 10,4% (S8 D24 I26) | 25,3% |
| TTS | small | CPU | 20 / 4 | palavra | 18 | 4465 / 7384 | 5050 | 0,28 | 2,7% (S7 D3 I5) | 25,3% |
| TTS | small | CPU | **30 / 5** | **palavra** | 12 | 6897 / 7960 | 7473 | **0,28** | **0,4%** (S1 D1 I0) | 19,9% |
| TTS | turbo q5_0 | CUDA | 20 / 4 | segmento | 18 | 2570 / 2708 | 3596 | 0,16 | 3,8% (S1 D2 I18) | 23,5% |
| TTS | turbo q5_0 | CUDA | 20 / 4 | palavra | 18 | 2558 / 2673 | 3551 | 0,16 | 4,3% (S1 D13 I10) | 23,5% |

Leitura:
- **Granularidade por palavra é a que funciona.** Com segmentos, o Whisper estica o último segmento da janela até a borda e corta o texto; os tempos não dizem onde a fala parou, e a deduplicação por tempo perde ou repete trechos. Com uma palavra por segmento os tempos são finos o bastante para o corte no meio da sobreposição.
- **Janelas de 30 s** (o contexto nativo do Whisper) recuperam quase todo o WER da transcrição completa (6,9% contra 5,3% no FLEURS). Janelas menores começam no meio de frases sem contexto e o modelo omite palavras (as deleções dominam com 10 s e 20 s).
- **Latência**: com 30/5 no `small` em CPU, cada janela sai ~7–8 s depois de fechada; uma palavra fica pronta entre ~8 s (fim da janela) e ~33 s (começo da janela) depois de falada. Com a GPU, o processamento por janela cai para ~2,6 s. Janelas de 10 s dão ~3 s de processamento, mas pior WER.
- A INV-01 foi conferida também na saída real: o harness aborta se dois finais se sobrepõem (não abortou em nenhuma execução).

### Deduplicação e INV-01

A regra completa está no cabeçalho de [`src/dedup.rs`](src/dedup.rs). Em resumo: cada segmento é preso à janela; segmentos que começam na borda esquerda de uma janela (exceto a primeira) são fragmentos e saem; segmentos cujo ponto médio cai na metade final da sobreposição são adiados para a próxima janela; segmentos cortados na borda direita são adiados se a próxima janela os vê inteiros, senão viram finais reivindicando o tempo só até o início da próxima janela; o que o último final já cobre sai; texto repetido na emenda sai; e o início de cada final é puxado para depois do fim do anterior, o que garante a ausência de sobreposição para qualquer entrada.

Testes em [`tests/dedup.rs`](tests/dedup.rs), pela interface pública:
- unitários com exemplos conhecidos (fala vista nas duas janelas, fragmento na borda, sobreposição de tempo, emenda de texto, palavra repetida legítima, segmento cortado nas duas variantes);
- `inv01_finais_nunca_se_sobrepoem` (proptest, entradas arbitrárias e incoerentes): finais em ordem, `início ≤ fim` e sem sobreposição;
- `inv01_cada_fala_aparece_exatamente_uma_vez` (proptest, modelo do Whisper com tremor nos tempos e fragmentos nas bordas): cada fala sai exatamente uma vez, em ordem, sem fragmentos extras;
- `inv01_ultimo_segmento_esticado_nao_engole_a_fala_seguinte` (proptest, o mesmo modelo com o defeito real de esticar o último segmento): nenhuma fala se perde nem sai inteira duas vezes.

Ciclo vermelho → verde registrado:
1. Os testes da deduplicação foram escritos contra um esboço que só concatenava as janelas; os 2 property tests da INV-01 e 4 dos 5 unitários falharam (`início depois do fim` e `sobreposição: f2 e f2`).
2. A primeira medição real (granularidade por segmento) mostrou um bug: o último segmento esticado até a borda virava final e escondia a fala seguinte (trecho "a migração do servidor e os próximos passos com o cliente" sumiu). O teste `segmento_cortado_no_fim_da_janela_nao_engole_o_seguinte` reproduz o caso real e falhou antes da correção; o property test `inv01_ultimo_segmento_esticado_…` generaliza o defeito e também falhou sem a regra de segmento cortado (`f4` perdido). Os contraexemplos encolhidos do proptest levaram aos ajustes de margem (guarda) da regra.
3. Limitação conhecida, documentada no próprio property test: com granularidade por segmento, o pedaço de um segmento esticado que a janela seguinte ouve pode sobrar como fragmento parcial (texto repetido, sem sobreposição de tempo). Por isso a recomendação é granularidade por palavra.

## Critério da spec e recomendação

**GO para tempo real**, com ressalvas:
- O critério (RTF < 0,5 em pelo menos um modelo com WER aceitável) é atendido pelo **`small`**: RTF 0,21 na CPU e 0,09 na GPU, WER 5,3% no FLEURS (erros quase só em nomes próprios e grafia) e 0,9% no TTS. Julgo esse WER aceitável para notas e extração de decisões/tarefas. O `base` é mais rápido, mas o WER dobra (10,6%). O `turbo` só passa na GPU (f16 0,35; q5_0 0,20) e, nestas amostras, não ficou mais preciso que o `small` por causa de trechos pulados.
- Configuração recomendada para o app: `small`, janelas de 30 s com 5 s de sobreposição, `-ml 1 -sow` (palavra) e o deduplicador deste spike; CUDA quando houver GPU NVIDIA, CPU como fallback.
- **"Processar depois da reunião"** continua sendo a opção para máquinas mais fracas que esta ou quando a CPU estiver disputada: a transcrição completa do `small` em CPU leva ~1 min para 5 min de áudio (RTF 0,21), e o `turbo` em CPU (RTF ~0,7–0,9) só serve nesse modo.

## Riscos

- **CPU disputada**: em CPU o `small` ocupa ~5,7 núcleos (47% da máquina) enquanto transcreve. Numa chamada real (navegador, vídeo, captura), o RTF vai piorar; não foi medido com carga concorrente.
- **Trechos pulados** pelo Whisper (visto no turbo): perdem frases inteiras sem aviso. Mitigar com VAD e/ou checagem de lacuna entre segmentos (ligado à INV-03).
- **Amostras otimistas**: FLEURS é fala lida e limpa; TTS é ainda mais. Reunião real tem sobreposição de falantes, ruído, gírias e áudio comprimido. O WER real deve ser maior.
- **Latência alta** com janelas de 30 s (8–33 s por palavra). Janelas menores pioram o WER; texto "provisório" na UI (mostrar a janela atual antes da deduplicação) pode ser necessário.
- **Binário CUDA de 700 MB** (com cuBLAS/cudart): pesa na distribuição do app; o binário CPU tem 9 MB.
- Medições com uma execução por combinação; variação entre execuções não foi medida.

## Pendências

- Repetir o benchmark 3× e reportar média e desvio; medir com carga concorrente (chamada de vídeo aberta).
- Testar com a amostra do S1 (captura WASAPI real, gravação própria) quando ela existir.
- Testar VAD (`--vad`, modelo Silero do whisper.cpp) para cortar janelas em silêncios em vez de tempo fixo, e ver se reduz trechos pulados e latência.
- Integrar via biblioteca (whisper-rs ou FFI) com o modelo carregado uma vez, em vez de um processo por janela, e medir a latência real.
- Medir em Linux (opcional na spec).
- Registrar a INV-01 como `testada` em [`docs/invariantes.md`](../../docs/invariantes.md) apontando para `tests/dedup.rs` (fora da fronteira deste spike; fica para o coordenador).
