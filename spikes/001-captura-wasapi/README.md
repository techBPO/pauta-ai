# Spike S1: captura WASAPI (Windows)

Spec: [`.specs/001-spikes/spec.md`](../../.specs/001-spikes/spec.md), seção S1 (R1.1 a R1.3).

## Objetivo

Provar que dá para capturar em Rust, em **streams separados**, o microfone e o áudio do sistema (loopback da saída padrão), com timestamp por pacote. Também queremos:

- normalizar cada stream para 16 kHz mono;
- detectar toda lacuna (INV-03) e manter os timestamps monotônicos (INV-02);
- medir a deriva entre os streams;
- descobrir o que acontece quando a saída padrão muda no meio da gravação.

## Resumo dos resultados (2026-12-05)

| Critério da spec | Resultado |
|---|---|
| 10 min sem lacuna > 100 ms | **Passou.** Loopback: 0 lacunas. Microfone: 4 pacotes com `DATA_DISCONTINUITY`, cada um com no máximo 0,065 ms de desvio no QPC. Maior lacuna: **0,065 ms**. |
| Deriva entre os streams medida | **+61,4 ppm** (microfone − loopback), ou seja **+36,9 ms em 600 s**. A deriva do microfone variou de 15 a 49 ppm ao longo da gravação (detalhe abaixo). |
| Troca de dispositivo documentada | Sem erro no stream antigo: ele continua no dispositivo antigo. O binário detecta a troca (`IMMNotificationClient`) e reabre no novo padrão. Lacuna medida e registrada: **58 a 170 ms**. |
| Suspensão e Bluetooth documentados | **Pendente: teste manual** (passos abaixo). |

## Hardware e ambiente da medição

- CPU Ryzen 5 5500, 24 GB de RAM, Windows 11 Pro (build 26100).
- Rust 1.99.1 MSVC, fixado em `rust-toolchain.toml`.
- Saída padrão durante a medição: "Alto-falantes (fifine Microphone)", saída de fone de um microfone USB fifine.
- Microfone usado: "Microfone (USB Camera)", o microfone de uma webcam USB a 16 kHz. Escolhi esse porque tem um relógio independente da saída.
  - Nesta máquina a **entrada padrão é um cabo virtual** (VB-Audio "CABLE Output"). Por isso a gravação usou `--mic "USB Camera"`. Sem `--mic`, o binário usa a entrada padrão.
- Segunda saída usada no teste de troca: "MN101 (NVIDIA High Definition Audio)", áudio HDMI do monitor.
- Formato da captura: o motor do Windows converte cada stream para float32 a 48 kHz (`AUTOCONVERTPCM`). O número de canais é o do mix do dispositivo: 2 no loopback, 1 no microfone.

## Pré-requisitos

- Windows 10/11 com pelo menos uma saída e uma entrada de áudio ativas.
- Rust via rustup: o `rust-toolchain.toml` instala a 1.99.1 sozinho. Também é preciso o Visual Studio Build Tools (MSVC). Não precisa de cmake.
- Para o som de teste: voz TTS pt-BR do Windows (ex.: "Microsoft Maria") e PowerShell 5.1.

## Comandos

Rode tudo a partir de `spikes/001-captura-wasapi/`.

```powershell
# Compilar e testar
cargo build --release
cargo test
cargo clippy --all-targets
cargo fmt --check

# Listar dispositivos (* = padrão)
.\target\release\captura-wasapi.exe dispositivos

# Medição de 10 minutos (R1.1, R1.2, critério de lacunas e deriva).
# O TTS em loop mantém som na saída durante toda a gravação.
Start-Process powershell -ArgumentList '-NoProfile','-ExecutionPolicy','Bypass','-File','scripts\tocar-tts.ps1','-Segundos','640'
Start-Sleep 5
.\target\release\captura-wasapi.exe gravar --duracao 600 --saida out\10min --mic "USB Camera"

# Troca da saída padrão no meio da gravação (R1.3): A -> B aos 30 s, B -> A aos 60 s
powershell -ExecutionPolicy Bypass -File scripts\teste-troca.ps1 -A fifine -B MN101 -Saida out\troca-reabrir
powershell -ExecutionPolicy Bypass -File scripts\teste-troca.ps1 -A fifine -B MN101 -Saida out\troca-sem-reabrir -SemReabrir
powershell -ExecutionPolicy Bypass -File scripts\teste-troca.ps1 -A fifine -B MN101 -Saida out\troca-autoroteado -Autoroteado

# Loopback sem o stream de silêncio que mantém a saída ativa (TTS só entre ~10 e ~25 s)
powershell -ExecutionPolicy Bypass -File scripts\teste-silencio.ps1 -Saida out\silencio

# Trocar a saída padrão à mão (nome parcial, sem diferenciar maiúsculas)
.\target\release\captura-wasapi.exe trocar-saida fifine

# Timestamp (QPC) de um quadro qualquer do WAV de 48 kHz (ex.: o quadro 240000 = 5 s)
.\target\release\captura-wasapi.exe qpc-do-quadro out\quadro\mic_pacotes.csv 240000
```

Troque `fifine`, `MN101` e `USB Camera` por trechos dos nomes dos dispositivos da sua máquina, como aparecem em `dispositivos`. O teste de troca sempre devolve a saída padrão para `-A` no fim.

### Opções de `gravar`

| Opção | Padrão | Efeito |
|---|---|---|
| `--duracao S` | 60 | Duração em segundos |
| `--saida DIR` | `out/sessao-<n>` | Pasta dos arquivos |
| `--tolerancia-ms MS` | 2 | Desvio de QPC acima do qual um pacote vira lacuna |
| `--mic TRECHO` | entrada padrão | Fixa o microfone pelo nome |
| `--sem-mic` | — | Só o loopback |
| `--sem-manter-saida` | — | Não toca silêncio na saída padrão (ver "Loopback em silêncio") |
| `--sem-reabrir` | — | Não reabre o loopback quando o padrão muda |
| `--loopback-autoroteado` | — | Abre o loopback pelo endpoint virtual "saída padrão" (`ActivateAudioInterfaceAsync`) |

### Arquivos gerados (em `out/`, fora do Git)

| Arquivo | Conteúdo |
|---|---|
| `<stream>_48k.wav` | Áudio capturado, float32 48 kHz. As lacunas são preenchidas com zeros, então a posição no arquivo segue o QPC. |
| `<stream>_16k.wav` | Normalizado: mono, 16 kHz, PCM 16 bits (FFT do `rubato`) |
| `<stream>_pacotes.csv` | Um pacote por linha: `qpc_100ns` (bruto, do WASAPI), `qpc_ref_100ns` (referência usada; ver "Timestamp por quadro"), `posicao_dispositivo`, `quadros`, `inicio_saida_quadros`, `zeros_antes`, as flags `descontinuidade`, `silencioso`, `erro_timestamp` e `reabertura`, e o `pico` |
| `<stream>_lacunas.jsonl` | Uma lacuna por linha: causa, duração, quadros zerados, QPC esperado e real, e `fonte_duracao` (`qpc`, `posicao_dispositivo` ou `desconhecida`) |
| `eventos.jsonl` | Abertura de streams, notificações de troca do padrão, erros e reaberturas, com QPC |
| `resumo.json` | Totais por stream, lacunas por causa, jitter, deriva e o critério de 100 ms |

`stream` é `mic` ou `loopback`.

## Como funciona

- **Streams separados:** cada stream tem sua thread de captura, em modo compartilhado orientado a evento e com buffer de 200 ms, e sua thread de gravação, ligadas por um canal. O loopback abre o endpoint de saída com `AUDCLNT_STREAMFLAGS_LOOPBACK`. Disco e reamostragem nunca rodam na thread que esvazia o buffer do WASAPI.
- **Timestamp por pacote:** `IAudioCaptureClient::GetBuffer` devolve a posição do dispositivo e o QPC (em 100 ns) do primeiro quadro, mais as flags. O CSV guarda tudo. A crate `wasapi` 0.28 expõe esses dados em `BufferInfo`.
- **Timestamp por quadro (R1.1):** o WASAPI não dá um QPC por quadro, só o do primeiro quadro de cada pacote. Os quadros de um pacote são contíguos, então o timestamp do quadro `i` do pacote é `qpc_ref_100ns + round(i × 10⁷ / 48000)`. Para um quadro `n` do WAV de 48 kHz: ache a linha do CSV com `inicio_saida_quadros ≤ n < inicio_saida_quadros + quadros` e use `i = n − inicio_saida_quadros`. Se `n` cair nos zeros de uma lacuna, o tempo é contado para trás a partir do pacote seguinte (`qpc_ref − (inicio_saida_quadros − n) / taxa`) e o quadro é marcado como "preenchido". A conta está em `src/quadros.rs`, com testes de valor literal, e o subcomando `qpc-do-quadro <csv> <n>` faz a consulta. O erro dessa derivação é o jitter do QPC por pacote (p99 de 0,5 a 0,8 ms nas medições abaixo); a deriva entre o relógio do dispositivo e o QPC dentro de um pacote de 10 ms é menor que 1 µs.
- **Detector de lacunas** (`src/lacunas.rs`, lógica pura): compara o QPC de cada pacote com `QPC do anterior + quadros do anterior / taxa`. Um desvio acima da tolerância vira lacuna, classificada como:
  - `descontinuidade`: a flag `DATA_DISCONTINUITY` veio junto (perda);
  - `sem_pacotes`: sem a flag, que é o caso do loopback com a saída parada;
  - `troca_de_dispositivo`: primeiro pacote depois de reabrir;
  - `sobreposicao`: o timestamp voltou.

  As lacunas positivas são preenchidas com zeros, para os dois arquivos ficarem alinhados ao QPC. Uma `DATA_DISCONTINUITY` sem atraso mensurável também é registrada. Nada passa em silêncio.

  **`TIMESTAMP_ERROR`:** o QPC desse pacote é descartado, mas o pacote continua sendo avaliado. A lacuna sai da diferença de **posição do dispositivo** (`posição − (posição anterior + quadros anteriores)`), com `fonte_duracao = posicao_dispositivo`. O QPC de referência do pacote passa a ser o estimado (esperado + lacuna) e serve de âncora para o próximo. Se o erro vier logo depois de reabrir o stream (quando a posição recomeça), a lacuna é registrada com `fonte_duracao = desconhecida` e sem zeros. `DATA_DISCONTINUITY` e reabertura **sempre** geram registro, com ou sem timestamp confiável. Se o primeiro pacote do stream vier com erro, não há âncora de QPC: o próximo pacote é avaliado pela posição e o QPC dele vira a âncora. Nenhum pacote com `TIMESTAMP_ERROR` apareceu nas medições (0 em todas as gravações), então essa regra só é exercitada pelos testes.
- **Deriva** (`src/deriva.rs`): por seção contínua (toda lacuna abre uma nova seção, porque os zeros vêm do próprio QPC e esconderiam a deriva; todo pacote com `TIMESTAMP_ERROR` também, porque sem o QPC dele o próximo pacote válido misturaria um QPC posterior com a contagem de quadros anterior), compara os quadros recebidos com o tempo QPC entre o primeiro e o último pacote. O resultado sai em ppm e em ms acumulados. A deriva entre streams é a diferença de ppm, projetada em ms sobre a duração comum.
- **Troca de dispositivo:** o binário registra um `IMMNotificationClient`. Quando muda o padrão de saída (papel Console), a thread do loopback confere se o padrão é mesmo outro dispositivo. O Windows manda várias notificações por troca, uma por papel e às vezes repetidas, e sem essa conferência o stream reabria duas vezes. Se mudou, ela fecha o stream e reabre no novo padrão, e o detector registra a lacuna da troca.
- **Saída mantida ativa:** por padrão, uma thread toca silêncio na saída padrão. Assim o motor sempre tem um stream de render ativo e o loopback recebe pacotes contínuos mesmo sem som. Ela também acompanha a troca de dispositivo.
- **Troca programática da saída:** o subcomando `trocar-saida` chama `IPolicyConfig::SetDefaultEndpoint` para os três papéis. É uma interface COM não documentada, a mesma de EarTrumpet e SoundSwitch, e serve **só para o teste**: o produto não deve depender dela.

## Resultados medidos

Data: 2026-12-05. Hardware: o da seção acima.

### 10 minutos contínuos (`out/10min`)

Gravação de 600 s com o TTS pt-BR em loop na saída padrão e o microfone da webcam aberto.

| | Loopback (fifine USB, 2 canais) | Microfone (webcam USB, 1 canal) |
|---|---|---|
| Pacotes | 60 013 | 60 014 |
| Quadros recebidos (48 kHz) | 28 806 240 | 28 806 625 |
| Pacotes com som (pico > 1e-4) | 51 666 | 59 995 |
| Pacotes com `DATA_DISCONTINUITY` | 1 (o primeiro, normal) | 5 (o primeiro + 4) |
| Pacotes com `SILENT` / `TIMESTAMP_ERROR` | 0 / 0 | 0 / 0 |
| Lacunas registradas | 0 | 4, todas `descontinuidade`, desvio máx. 0,065 ms, 8 quadros zerados no total |
| **Maior lacuna** | **0 ms** | **0,065 ms** |
| Jitter do QPC (p99 / máx.) | 0,54 / 0,57 ms | 0,82 / 1,98 ms |
| Deriva vs. QPC | **−23,9 ppm** (−14,4 ms em 600 s) | **+37,5 ppm** (+22,5 ms em 600 s) |
| Duração do WAV 16 kHz | 600,130 s (9 602 080 amostras) | 600,138 s (9 602 211 amostras) |
| Tempo da normalização para 16 kHz | 1,4 s | 1,0 s |

- **Deriva entre os streams (microfone − loopback): +61,4 ppm, +36,9 ms em 600 s.**
- Critério de 100 ms: **passou**, com folga de mais de três ordens de grandeza.

A deriva não é constante. Medida por minuto a partir dos CSVs:

| Minuto | 1 | 2 | 3 | 4 | 5 | 6 | 7 | 8 | 9 | 10 |
|---|---|---|---|---|---|---|---|---|---|---|
| Loopback (ppm) | −23,6 | −24,3 | −23,7 | −23,8 | −24,2 | −25,5 | −22,2 | −24,1 | −23,7 | −24,1 |
| Microfone (ppm) | 15,0 | 46,5 | 48,7 | 44,8 | 41,6 | 39,0 | 37,3 | 33,0 | 33,6 | 32,4 |

O loopback é estável. O microfone da webcam varia de 15 a 49 ppm: aquecimento do cristal ou ajuste do conversor de taxa do motor, já que o dispositivo é de 16 kHz. Uma gravação de 90 s com os mesmos dispositivos (`out/troca-sem-reabrir`) mediu +29 ppm entre os streams. A incerteza do método é de cerca de ±1 ms (jitter nas pontas) dividido pela duração: ±1,7 ppm em 10 min, ±11 ppm em 90 s.

**Consequência para o produto:** alinhar os streams pelo QPC de cada pacote, nunca por um fator fixo de correção. A deriva entre fontes acumula dezenas de ms por reunião (cerca de 220 ms por hora neste par de dispositivos).

### Troca da saída padrão durante a gravação (`out/troca-*`)

Gravação de 90 s com o TTS em loop. Aos 30 s a saída padrão passa de fifine para MN101 (HDMI); aos 60 s volta para fifine. A troca é feita por outro processo (`trocar-saida`, cuja chamada levou de 35 a 48 ms).

| Modo do loopback | O que acontece com o stream | Lacuna fifine → MN101 | Lacuna MN101 → fifine |
|---|---|---|---|
| Endpoint fixo + reabrir na notificação (padrão do binário) | Nenhum erro. O binário recebe a notificação, fecha e reabre no novo padrão. | **170,1 ms** | **58,0 ms** |
| Endpoint fixo, `--sem-reabrir` | **Nenhum erro e nenhuma lacuna: o stream continua capturando o dispositivo antigo.** | 0 (fica no fifine) | 0 |
| Endpoint virtual autoroteado (`--loopback-autoroteado`) | `GetBuffer` falha com **0x88890004 = `AUDCLNT_E_DEVICE_INVALIDATED`**: o loopback autoroteado **não** migra sozinho. O binário reabre depois do erro. | **230,6 ms** | **47,5 ms** |

Observações:

- Não houve `AUDCLNT_E_DEVICE_INVALIDATED` no stream de endpoint fixo: o dispositivo antigo continua existindo. Esse erro só aparece no modo autoroteado ou, presumivelmente, quando o dispositivo some (USB ou Bluetooth desconectado, que fica pendente de teste manual).
- A lacuna é maior ao abrir o HDMI (170 a 230 ms) do que ao voltar para o USB (47 a 58 ms). Toda lacuna de troca fica em `loopback_lacunas.jsonl` com causa `troca_de_dispositivo` e é preenchida com zeros.
- O microfone não foi afetado pelas trocas de saída: nenhuma lacuna além de uma `DATA_DISCONTINUITY` de 0,05 ms.
- **Achado importante:** o `System.Media.SoundPlayer` (o TTS) **não seguiu** a troca e continuou tocando no fifine. Com o modo "seguir o padrão", o loopback no MN101 gravou silêncio: 3 de 2 991 pacotes com som. Com `--sem-reabrir` o TTS continuou sendo gravado: 2 587 de 3 010 pacotes com som. Ou seja, "seguir a saída padrão" não garante capturar o app da reunião, porque Teams, Zoom e navegador escolhem o próprio dispositivo e podem ficar no antigo. Fica como risco para o marco da captura no desktop.

### Loopback em silêncio (`out/silencio`, `out/silencio-cable16`)

A documentação do WASAPI e a experiência comum dizem que o loopback não entrega pacotes enquanto nada toca na saída. Para cobrir esse caso, o binário tem o detector (causa `sem_pacotes`, coberta por teste) e o stream de silêncio que mantém a saída ativa.

Nesta máquina o comportamento **não se reproduziu**. Com `--sem-manter-saida` e o TTS só entre ~10 e ~25 s, o loopback entregou 100 pacotes por segundo o tempo todo, sem a flag `SILENT` e com zeros no áudio. Isso valeu tanto na saída fifine quanto numa saída virtual ociosa ("CABLE In 16ch"): 3 996 pacotes em 40 s e nenhuma lacuna. Pode ser outro processo mantendo os endpoints ativos (há VB-Audio e Voicemeeter instalados) ou uma mudança do build 26100; não deu para isolar. Manter a saída ativa custa pouco e garante pacotes contínuos nas duas hipóteses, então recomendo manter.

### Testes automatizados

`cargo test` roda 26 testes unitários e 2 property tests (`proptest`, 512 casos cada):

- **Detector de lacunas:** pacotes contíguos a 48 kHz e a 44,1 kHz; atraso de 150 ms vira lacuna `sem_pacotes` com 7 200 zeros; flag de descontinuidade; jitter dentro da tolerância; timestamp que volta; reabertura; flag no primeiro pacote; desvio exposto. Com `TIMESTAMP_ERROR`: junto de `DATA_DISCONTINUITY` e com a posição pulando 7 200 quadros, vira lacuna `descontinuidade` de 150 ms pela posição; na reabertura, lacuna `troca_de_dispositivo` com duração desconhecida; um pacote válido depois de um com QPC lixo não vira lacuna falsa; a linha do JSONL de lacunas traz `fonte_duracao` (literal `"posicao_dispositivo"`).
- **Deriva:** 10 ppm/6 ms em 600 s a 48 kHz; −33,3 ppm/−10 ms em 300 s a 44,1 kHz; seções combinadas; diferença entre streams; a sequência válido–inválido–válido encerra a seção (960 quadros em 20,001 ms dão −0,001 ms e −10⁶/20001 ppm).
- **Timestamp por quadro:** quadro dentro do pacote (QPC + índice/taxa), quadro na lacuna (contado para trás) e quadro depois do fim.
- **Normalização:** média dos canais, saturação em i16, 1 s a 48 kHz e a 44,1 kHz viram 16 000 amostras, e o seno de 1 kHz mantém RMS de 1/√2 e período de 16 amostras.
- **Property test de flags combinadas** (`tests/propriedades.rs`, INV-03): pacotes com `TIMESTAMP_ERROR` (QPC lixo, 30%), `DATA_DISCONTINUITY` espontânea (10%) e lacunas injetadas em quadros, com ou sem a flag. Toda lacuna injetada e toda flag viram exatamente um registro, os zeros batem com a lacuna (±1 quadro) e nenhum pacote contíguo vira lacuna falsa.
- **Property test** (`tests/propriedades.rs`), cobrindo INV-02 e INV-03: para qualquer sequência de pacotes (1 a 4 000 quadros, a 16, 44,1, 48 ou 96 kHz) com lacunas injetadas acima da tolerância, a posição de saída é estritamente crescente, toda lacuna injetada é registrada exatamente uma vez, os zeros batem com a lacuna (±1 quadro) e o total na saída é igual a quadros mais zeros. O valor esperado vem do gerador, não do detector.

Todos os testes foram vistos falhando antes da implementação: primeiro com stubs (15 de 17 vermelhos, e o property test com contraexemplo mínimo), depois o teste de `desvio_100ns` falhando ao compilar antes de o campo existir. Na revisão, o property test de flags combinadas falhou no código antigo: em debug, overflow com QPC lixo; em release, "lacuna falsa no pacote 1". Os três testes unitários de `TIMESTAMP_ERROR`, o de deriva válido–inválido–válido (`duracao = 1.010001` em vez de 0,020001) e os de timestamp por quadro também falharam antes do conserto. Últimas linhas de `cargo test`:

```
test result: ok. 26 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
test flags_combinadas_nunca_escondem_lacuna ... ok
test toda_lacuna_injetada_e_registrada_e_a_saida_e_monotonica ... ok
test result: ok. 2 passed; 0 failed; 0 ignored; 0 measured; 0 filtered out
```

As correções da revisão (`TIMESTAMP_ERROR` no detector e na deriva) não mudam os números medidos: nenhuma gravação teve pacote com essa flag, e para QPC válido a conta é a mesma. Por isso a gravação de 10 minutos não foi refeita. Os CSVs de `out/10min` são anteriores à coluna `qpc_ref_100ns`, então `qpc-do-quadro` não os lê. Nesses arquivos a referência é o próprio `qpc_100ns`, porque não houve erro de timestamp. Uma gravação curta de 10 s (`out/quadro`) confirmou a coluna nova e o subcomando.

Sugestão para `docs/invariantes.md`, a cargo do coordenador porque o arquivo fica fora desta pasta: INV-02 e INV-03 passam a ter cobertura em `spikes/001-captura-wasapi/tests/propriedades.rs`. Essa cobertura vale para a lógica do spike; o módulo de produto vai precisar do próprio teste.

## Pendente: teste manual (mantenedor)

### Fone Bluetooth conectado e desconectado no meio da gravação

1. Pareie o fone antes e deixe-o desligado. Saída padrão: a de sempre (ex.: alto-falantes).
2. Em um terminal, toque o TTS: `powershell -ExecutionPolicy Bypass -File scripts\tocar-tts.ps1 -Segundos 200`.
3. Em outro: `.\target\release\captura-wasapi.exe gravar --duracao 180 --saida out\bluetooth`. Sem `--mic`, o microfone padrão também entra; troque por `--mic "<nome>"` se quiser.
4. Aos ~30 s, ligue o fone. O Windows costuma torná-lo padrão sozinho. Aos ~90 s, desligue o fone. Aos ~120 s, ligue de novo e, se o Windows oferecer, use o perfil "Headset/Hands-Free" (fone com microfone, típico de chamada).
5. O que observar:
   - em `out\bluetooth\eventos.jsonl`: `padrao_mudou`, `estado_dispositivo`, `reabrindo_por_troca_do_padrao`, `erro_no_stream` (esperado `0x88890004 AUDCLNT_E_DEVICE_INVALIDATED` ao desligar) e `stream_aberto` com o nome do dispositivo;
   - em `loopback_lacunas.jsonl` e `mic_lacunas.jsonl`: a duração de cada lacuna `troca_de_dispositivo` (o Bluetooth deve ser bem mais lento que o USB e o HDMI);
   - se o perfil Hands-Free virar entrada padrão, a taxa do mix cai para 8 ou 16 kHz. O formato pedido continua 48 kHz porque o autoconvert reamostra: confira o áudio em `*_16k.wav`;
   - `resumo.json`: `maior_lacuna_ms` (fora as trocas) continua abaixo de 100 ms?

### Suspender e retomar o Windows durante a gravação

1. Toque o TTS (passo 2 acima) e rode `.\target\release\captura-wasapi.exe gravar --duracao 240 --saida out\suspensao`.
2. Aos ~60 s, suspenda (Iniciar > Energia > Suspender). Espere ~60 s e retome.
3. O que observar:
   - `eventos.jsonl`: erros (`erro_no_stream`, `erro_ao_abrir`), reaberturas e o tempo até `stream_aberto`;
   - `*_lacunas.jsonl`: uma lacuna do tamanho da suspensão. Se ela não aparecer, os QPC "pularam" junto com a suspensão e a lacuna escapou (violaria INV-03). Compare com o relógio de parede: `t_ms` nos eventos usa `Instant`;
   - a duração de `--duracao` é medida com `Instant`, então a gravação pode terminar antes do previsto em tempo de parede;
   - se o processo travar ou morrer, anote a última linha de `eventos.jsonl`.

## Riscos

- **Seguir a saída padrão não basta:** apps que não seguem o padrão (o `SoundPlayer` não seguiu) continuam tocando no dispositivo antigo. O desktop precisa decidir entre seguir o padrão, gravar o dispositivo do app da reunião (loopback por processo, `AUDCLNT` process loopback, já exposto pela crate em `new_application_loopback_client`) ou permitir que o usuário escolha. Isso merece um spike curto antes do marco do desktop.
- **Deriva variável:** dezenas de ppm entre dispositivos, mudando ao longo da gravação. Alinhar pelo QPC de cada pacote; nada de fator fixo.
- **Lacuna inevitável na troca:** de 50 a 230 ms por troca. Ela é registrada e preenchida (INV-03), mas o trecho se perde. A UI precisa mostrar.
- **`IPolicyConfig` é não documentada:** usada só no teste.
- **Comportamento do loopback em silêncio depende do ambiente:** aqui os pacotes foram contínuos mesmo sem som; em outras máquinas podem não ser. O stream de silêncio mais o detector cobrem os dois casos.
- **Primeiro pacote com conversor de taxa:** num teste curto com o microfone de 16 kHz, o primeiro pacote veio com 385 quadros em vez de 480 (o filtro do conversor enchendo). O detector registrou uma lacuna de 2,0 ms no início, que é real e inofensiva. Isso não se repetiu na gravação de 10 minutos.

## O que ficou pendente

- Teste manual de Bluetooth e de suspensão (passos acima).
- Repetir a gravação de 10 minutos numa máquina limpa, sem VB-Audio nem Voicemeeter, para confirmar o comportamento do loopback em silêncio.
- Medir com o microfone padrão de uma máquina típica (aqui a entrada padrão é um cabo virtual).
- Loopback por processo (o app da reunião) como alternativa a seguir a saída padrão.

## Versões

| Item | Versão |
|---|---|
| Rust | 1.99.1 (`rust-toolchain.toml`) |
| `wasapi` | 0.28.0 |
| `windows` / `windows-core` | 0.62.2 (as mesmas da `wasapi`) |
| `hound` | 3.5.1 |
| `rubato` | 5.1.0 (com `audioadapter-buffers` 5.2.0) |
| `serde` / `serde_json` | 1.0.229 / 1.0.154 |
| `proptest` (dev) | 1.12.0 |

O `Cargo.lock` está versionado.
