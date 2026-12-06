# Spike S2: Whisper.cpp em português

Spec: [`.specs/001-spikes/spec.md`](../../.specs/001-spikes/spec.md), seção S2 (R2.1–R2.3).

## Objetivo

Saber se o Whisper.cpp transcreve pt-BR localmente, no hardware alvo, rápido e bem o bastante para tempo real, e como fica a transcrição incremental por janelas com sobreposição.

- **R2.1** transcrever uma amostra pública em pt-BR com os modelos base, small e turbo;
- **R2.2** janelas incrementais com sobreposição e deduplicação (respeitando a INV-01);
- **R2.3** medir RTF, CPU, RAM e WER contra uma transcrição de referência.

## Resultado em uma linha

**GO com `small`; medições de uma execução cada.** Critério fixado pelo mantenedor: RTF < 0,5 e WER de até 10% no FLEURS pt-BR. O `small` tem RTF 0,21 na CPU (0,09 na GPU) e WER de 5,3% no FLEURS. Em janelas incrementais de 30 s com 5 s de sobreposição e deduplicação por palavra, o WER fica em 6,9% (FLEURS) e 0,5% (TTS), processando cada janela em 25–30% do tempo real. O `turbo` só fica abaixo de 0,5 na GPU.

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

Implementado em [`src/wer.rs`](src/wer.rs) (distância de edição entre palavras, S + D + I sobre N) e [`src/normalizar.rs`](src/normalizar.rs). A normalização vale igual para referência e hipótese: minúsculas; acentos mantidos; pontuação e hífen viram separadores; números em algarismos viram cardinais por extenso, com `.` de milhar e `,` decimal do pt-BR (`19` → `dezenove`, `1.500` → `mil e quinhentos`, `1.234,56` → `mil duzentos e trinta e quatro vírgula cinquenta e seis`, `80%` → `oitenta por cento`; um `.` que não forma grupos de milhar, como `3.14`, é decimal); gênero dos numerais unificado no masculino (`duas` → `dois`, `duzentas` → `duzentos`) e `quatorze` → `catorze`. `uma` só vira `um` dentro de expressão numérica (`vinte e uma`, `uma mil`, `uma vírgula cinco`); como artigo (`uma reunião`, `uma vírgula na frase`) fica como está, então trocar o artigo conta como erro. Os testes unitários usam exemplos calculados à mão; os property tests de [`tests/normalizar.rs`](tests/normalizar.rs) generalizam as correções: `artigo_uma_e_preservado` (qualquer frase com "uma" seguido de palavra não numérica, com ou sem "vírgula" no meio, preserva "uma") e `milhar_com_decimal_e_o_mesmo_numero` / `milhar_sem_decimal_e_o_mesmo_numero` (qualquer inteiro de 1.000 a 999.999.999.999, com ou sem decimal de dois dígitos, escrito com pontos de milhar tem a mesma forma por extenso que sem eles).

Depois das revisões (normalização de `uma`, de `uma vírgula` e de `1.234,56`), o WER da transcrição completa foi recalculado a partir das hipóteses já gravadas em `out/bench/*.txt`, sem retranscrever (`./target/release/recalcular_wer`): nenhum valor mudou, porque as amostras não têm `uma` como artigo nos pontos de erro nem números com milhar e decimal juntos.

## Comandos (PowerShell ou Git Bash, a partir desta pasta)

Pré-requisitos: Windows 10/11 x64, Python 3.10+ (só biblioteca padrão), Rust via rustup (o `rust-toolchain.toml` fixa 1.99.1), voz pt-BR "Microsoft Maria" instalada (para o TTS), ~3,5 GB livres. Para o backend CUDA: GPU NVIDIA com driver que suporte CUDA 12.4. Não precisa de cmake: os binários são os oficiais.

```sh
# 1. Downloads com SHA-256 conferido (binários CPU e CUDA, 4 modelos, FLEURS pt_br test)
python -I scripts/baixar.py
#    ou só uma parte: python -I scripts/baixar.py cpu base small fleurs-tsv fleurs-audio

# 2. Amostras
python -I scripts/preparar_fleurs.py
powershell -NoProfile -ExecutionPolicy Bypass -File scripts/tts.ps1 -Texto texto/reuniao_sintetica.txt -Saida data/tts/reuniao_sintetica.wav

# 3. Testes (unitários + property tests da INV-01 e da normalização)
cargo test

# 4. Benchmark da transcrição completa (tabela em Markdown no stdout; detalhes em out/bench/)
cargo build --release
./target/release/bench --modelos base,small,turbo,turbo-q5_0 --backends cpu,cuda --amostras fleurs,tts --threads 6

# 5. Janelas incrementais (resumo no stdout; por janela em out/incremental/<nome>/resumo.json)
./target/release/janelas_incrementais --modelo small --backend cpu --amostra fleurs --janela 30000 --sobreposicao 5000 --guarda 0 --tolerancia 300 --granularidade palavra

# 6. Recalcular o WER da tabela completa a partir das saídas gravadas (sem retranscrever)
./target/release/recalcular_wer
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
| FLEURS | small | CPU | 10 / 2 | palavra | 38 | 3306 / 7594 | 3946 | 0,41 | 16,6% (S27 D54 I13) | 32,4% |
| FLEURS | small | CPU | 20 / 4 | segmento | 19 | 4764 / 7938 | 5619 | 0,30 | 18,6% (S24 D63 I18) | 30,4% |
| FLEURS | small | CPU | 20 / 4 | palavra | 19 | 4371 / 7122 | 4973 | 0,27 | 15,9% (S27 D56 I7) | 30,4% |
| FLEURS | small | CPU | **30 / 5** | **palavra** | 12 | 7587 / 8999 | 8226 | **0,30** | **6,9%** (S25 D4 I10) | 18,9% |
| FLEURS | turbo q5_0 | CUDA | 20 / 4 | segmento | 19 | 2685 / 3018 | 3891 | 0,17 | 23,7% (S19 D37 I78) | 28,3% |
| FLEURS | turbo q5_0 | CUDA | 20 / 4 | palavra | 19 | 2664 / 2816 | 3692 | 0,17 | 8,1% (S21 D17 I8) | 28,3% |
| TTS | small | CPU | 10 / 2 | palavra | 36 | 2709 / 3103 | 3295 | 0,34 | 5,9% (S4 D7 I22) | 28,3% |
| TTS | small | CPU | 20 / 4 | segmento | 18 | 3914 / 7139 | 4499 | 0,24 | 13,6% (S8 D24 I44) | 25,3% |
| TTS | small | CPU | 20 / 4 | palavra | 18 | 3770 / 5742 | 4323 | 0,24 | 3,4% (S7 D3 I9) | 25,3% |
| TTS | small | CPU | **30 / 5** | **palavra** | 12 | 6140 / 7864 | 6731 | **0,25** | **0,5%** (S1 D1 I1) | 19,9% |
| TTS | turbo q5_0 | CUDA | 20 / 4 | segmento | 18 | 2366 / 2446 | 3280 | 0,15 | 19,9% (S1 D2 I108) | 23,5% |
| TTS | turbo q5_0 | CUDA | 20 / 4 | palavra | 18 | 2407 / 2517 | 3338 | 0,15 | 5,0% (S1 D13 I14) | 23,5% |

Medido de novo depois da revisão (rodada 1), com `--tolerancia 300`. Comparado à versão anterior da deduplicação, que removia texto repetido sem conferir o tempo, as inserções subiram um pouco (texto repetido que agora só sai quando os tempos confirmam a mesma fala); a configuração recomendada (30/5, palavra) ficou igual no FLEURS (6,9%) e passou de 0,4% para 0,5% no TTS. Na granularidade por segmento as inserções sobem bastante (até 108 no TTS com o turbo): sem tempo por palavra, a emenda repetida não tem como ser confirmada, o que reforça a recomendação de usar palavra.

Leitura:
- **Granularidade por palavra é a que funciona.** Com segmentos, o Whisper estica o último segmento da janela até a borda e corta o texto; os tempos não dizem onde a fala parou, e a deduplicação por tempo perde ou repete trechos. Com uma palavra por segmento os tempos são finos o bastante para o corte no meio da sobreposição.
- **Janelas de 30 s** (o contexto nativo do Whisper) recuperam quase todo o WER da transcrição completa (6,9% contra 5,3% no FLEURS). Janelas menores começam no meio de frases sem contexto e o modelo omite palavras (as deleções dominam com 10 s e 20 s).
- **Latência**: com 30/5 no `small` em CPU, cada janela sai ~6–9 s depois de fechada; uma palavra fica pronta entre ~8 s (fim da janela) e ~33 s (começo da janela) depois de falada. Com a GPU, o processamento por janela cai para ~2,6 s. Janelas de 10 s dão ~3 s de processamento, mas pior WER.
- A INV-01 foi conferida também na saída real: o harness aborta se dois finais se sobrepõem (não abortou em nenhuma execução).

### Deduplicação e INV-01

A regra completa está no cabeçalho de [`src/dedup.rs`](src/dedup.rs). Em resumo: cada segmento é preso à janela; segmentos que começam na borda esquerda de uma janela (exceto a primeira) são fragmentos e saem; segmentos cujo ponto médio cai na metade final da sobreposição são adiados para a próxima janela; segmentos cortados na borda direita são adiados se a próxima janela os vê inteiros, senão viram finais reivindicando o tempo só até o início da próxima janela; o que o último final já cobre sai; texto repetido só sai quando os tempos confirmam que é a mesma fala (mesmo texto com início a até `--tolerancia` ms, padrão 300, ou palavras da emenda que se sobrepõem no tempo ao final anterior), de modo que uma frase legítima repetida em momentos distintos fica; e o início de cada final é puxado para depois do fim do anterior, o que garante a ausência de sobreposição para qualquer entrada.

Testes em [`tests/dedup.rs`](tests/dedup.rs), pela interface pública:
- unitários com exemplos conhecidos (fala vista nas duas janelas, fragmento na borda, sobreposição de tempo, emenda de texto com sobreposição temporal, palavra repetida legítima, frase idêntica em momentos distintos, prefixo repetido em fala seguinte, mesma fala com início compatível, segmento cortado nas duas variantes);
- `inv01_finais_nunca_se_sobrepoem` (proptest, entradas arbitrárias e incoerentes): finais em ordem, `início ≤ fim` e sem sobreposição;
- `inv01_cada_fala_aparece_exatamente_uma_vez` (proptest, modelo do Whisper com tremor nos tempos e fragmentos nas bordas; os rótulos das falas se repetem e uns são prefixo de outros, como "pode repetir" e "pode repetir por favor"): cada fala sai exatamente uma vez, em ordem, sem fragmentos extras, inclusive falas legítimas com o mesmo texto;
- `inv01_ultimo_segmento_esticado_nao_engole_a_fala_seguinte` (proptest, o mesmo modelo com o defeito real de esticar o último segmento): nenhuma fala se perde nem sai inteira duas vezes.

Ciclo vermelho → verde registrado:
1. Os testes da deduplicação foram escritos contra um esboço que só concatenava as janelas; os 2 property tests da INV-01 e 4 dos 5 unitários falharam (`início depois do fim` e `sobreposição: f2 e f2`).
2. A primeira medição real (granularidade por segmento) mostrou um bug: o último segmento esticado até a borda virava final e escondia a fala seguinte (trecho "a migração do servidor e os próximos passos com o cliente" sumiu). O teste `segmento_cortado_no_fim_da_janela_nao_engole_o_seguinte` reproduz o caso real e falhou antes da correção; o property test `inv01_ultimo_segmento_esticado_…` generaliza o defeito e também falhou sem a regra de segmento cortado (`f4` perdido). Os contraexemplos encolhidos do proptest levaram aos ajustes de margem (guarda) da regra.
3. Revisão (rodada 1): a deduplicação por texto descartava frase igual dentro da sobreposição e removia prefixos repetidos só pela sequência de palavras. Os testes `frase_identica_em_momentos_distintos_nao_some` e `prefixo_repetido_em_fala_seguinte_nao_e_removido` e os dois property tests com rótulos repetidos falharam antes da correção (saídas `["pode repetir"]` em vez de `["pode repetir", "pode repetir", "pode repetir"]` e `["vamos votar agora", "mesmo"]` em vez de `["vamos votar agora", "vamos votar agora mesmo"]`); depois da correção, tudo verde (também com 20 000 casos por property test). O teste antigo de emenda passou a exigir sobreposição temporal real (o segmento seguinte começa em 8400, antes do fim do anterior em 8900), e o de segmento cortado usa a continuação real do Whisper, sem palavras repetidas.
4. Revisão (rodadas 1 e 2) da normalização: os property tests de `tests/normalizar.rs` foram escritos antes das correções. Contra o código original, falharam `artigo_uma_e_preservado` (`["âç", "um", "aa", "aâ"]` em vez de `["âç", "uma", "aa", "aâ"]`) e `milhar_com_decimal_e_o_mesmo_numero` (`1.000,00` virava `um vírgula zero` em vez de `mil vírgula zero`); contra o código da rodada 1, `artigo_uma_e_preservado` ainda falhava no caso `uma vírgula aa` (o artigo virava `um`). O teste unitário `"uma vírgula na frase"` também falhou (`um vírgula na frase`). Depois da correção, tudo verde.
5. Limitação conhecida, documentada no próprio property test: com granularidade por segmento, o pedaço de um segmento esticado que a janela seguinte ouve pode sobrar como fragmento parcial (texto repetido, sem sobreposição de tempo). Por isso a recomendação é granularidade por palavra.

## Critério da spec e recomendação

**GO com `small`; medições de uma execução cada.** O mantenedor fixou o critério: RTF < 0,5 e WER de **até 10% no FLEURS pt-BR**.
- O **`small`** atende: RTF 0,21 na CPU e 0,09 na GPU, WER 5,3% no FLEURS na transcrição completa e 6,9% no modo incremental recomendado (janelas de 30 s com 5 s de sobreposição, por palavra), os dois abaixo de 10%; no TTS, 0,9% e 0,5%. Os erros são quase só nomes próprios e grafia. O `base` é mais rápido, mas fica fora do limite (10,6% na CPU, 10,8% na GPU). O `turbo` só passa na GPU (f16 0,35; q5_0 0,20) e, nestas amostras, não ficou mais preciso que o `small` por causa de trechos pulados.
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
