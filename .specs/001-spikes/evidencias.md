# Evidências da Spec 001

Data das medições: 2026-12-05. Hardware: AMD Ryzen 5 5500 (6 núcleos, 12 threads), 24 GB de RAM, NVIDIA GTX 1650 4 GB, Windows 11 Pro (build 26100). Os comandos para reproduzir cada número estão no `README.md` de cada spike.

A decisão GO/NO-GO é do mantenedor e fica registrada no PR. Abaixo, a recomendação.

| Spike | Recomendação | Em uma frase |
|---|---|---|
| S1 captura WASAPI | **GO parcial** | 10 min sem lacuna acima de 0,07 ms; troca de saída tratada. Bluetooth e suspensão (critério da spec) dependem de teste manual. |
| S2 Whisper.cpp pt-BR | **GO para tempo real com `small`** | RTF 0,21 na CPU (0,09 na GPU) com WER de 5,3% no FLEURS pt-BR, dentro do limite de 10% fixado pelo mantenedor. Cada medição rodou uma vez. |
| S3 Deepgram | **GO** | Na Deepgram real: WER de 5,0% em pt-BR, finais em p50 de ~260 ms, reconexão com 2 quedas sem perder nem duplicar finais. Custo de US$ 0,46/h (1 canal) a US$ 1,16/h (2 canais com diarização). |
| S4 Codex | **GO para o desktop local** | Login pelo fluxo oficial "Sign in with ChatGPT" para apps OSS aceito, com o escopo do plano; o Codex App Server isolado e sem ferramentas gerou JSON válido, com nulos corretos, e ignorou a injeção. Fluxo em preview; SaaS fora do fluxo aberto. |

## S1: captura WASAPI
Pasta: [`spikes/001-captura-wasapi/`](../../spikes/001-captura-wasapi/README.md). Rust com a crate `wasapi`.

**Resultados (10 min, microfone USB e loopback da saída USB):**

| | Loopback | Microfone |
|---|---|---|
| Lacunas | 0 | 4 descontinuidades, máx. 0,065 ms |
| Jitter do QPC (p99 / máx.) | 0,54 / 0,57 ms | 0,82 / 1,98 ms |
| Deriva em relação ao QPC | −23,9 ppm (−14,4 ms) | +37,5 ppm (+22,5 ms) |

- Critério "nenhuma lacuna > 100 ms": **atendido** (máx. 0,065 ms).
- Deriva entre os streams: +61,4 ppm (+36,9 ms em 10 min). A deriva do microfone variou de 15 a 49 ppm ao longo da gravação: alinhar os streams pelo QPC de cada pacote, nunca por um fator fixo.
- Normalização para 16 kHz mono: feita por stream (600,13 s de saída, ~1 s de processamento).
- Troca da saída padrão durante a gravação: com reabertura ao ser notificado, a lacuna foi de 58 a 170 ms, registrada; sem reabrir, o stream continua no dispositivo antigo sem erro; no modo autoroteado, falha com `AUDCLNT_E_DEVICE_INVALIDATED`.
- Testes: 25 unitários e 2 property tests (`proptest`) para INV-02 (timestamps monotônicos) e INV-03 (toda lacuna registrada, inclusive com `TIMESTAMP_ERROR` e descontinuidade combinados), vistos falhando antes da implementação. O timestamp de cada quadro é derivado do QPC do pacote e exposto na saída (R1.1).

**Riscos**
- O app que toca o som não segue necessariamente a troca da saída padrão: o player de teste continuou no dispositivo antigo. Seguir a saída padrão não garante capturar o app da reunião. Alternativa a avaliar no marco 002: loopback por processo.
- Nesta máquina o loopback entregou pacotes mesmo em silêncio (há cabos virtuais de áudio instalados). Em máquinas sem eles o comportamento documentado do WASAPI é parar de entregar pacotes. O detector de lacunas e um stream de silêncio cobrem os dois casos, mas convém repetir numa máquina limpa.
- A entrada padrão desta máquina é um cabo virtual; o teste usou o microfone da webcam explicitamente. O produto precisa deixar o usuário escolher o microfone.

**Pendente (teste manual do mantenedor):** fone Bluetooth conectado e desconectado no meio da gravação; suspender e retomar o Windows. Os passos estão no README do S1.

## S2: Whisper.cpp em português
Pasta: [`spikes/002-whisper-ptbr/`](../../spikes/002-whisper-ptbr/README.md). Binários oficiais do whisper.cpp (release `b5907`, CPU e CUDA 12.4), harness em Rust. Amostras: FLEURS pt-BR (302 s, CC BY 4.0) e voz sintética pt-BR lendo um texto de reunião escrito para o teste (283 s). O WER da voz sintética é otimista.

**Transcrição completa, amostra FLEURS (6 threads):**

| Modelo | Backend | RTF | RAM pico | CPU média | VRAM | WER |
|---|---|---|---|---|---|---|
| base | CPU | 0,085 | 429 MB | 46% | – | 10,6% |
| **small** | **CPU** | **0,210** | 898 MB | 47% | – | **5,3%** |
| turbo f16 | CPU | 0,774 | 1961 MB | 48% | – | 7,3% |
| turbo q5_0 | CPU | 0,883 | 957 MB | 49% | – | 6,2% |
| base | CUDA | 0,048 | 532 MB | 10% | 431 MB | 10,8% |
| **small** | **CUDA** | **0,089** | 519 MB | 9% | 893 MB | **5,5%** |
| turbo f16 | CUDA | 0,346 | 536 MB | 8% | 1723 MB | 8,1% |
| turbo q5_0 | CUDA | 0,204 | 786 MB | 9% | 925 MB | 9,4% |

**Janelas incrementais com sobreposição** (deduplicação por palavra): `small` na CPU com janelas de 30 s e 5 s de sobreposição ocupa 0,29 do tempo real, com WER de 6,9% (FLEURS). Sem deduplicação o WER sobe para 19–32%. A deduplicação por segmento inteiro falha (o Whisper estica o último segmento até a borda da janela); só a deduplicação por palavra funciona.

- Critério "RTF < 0,5 com WER aceitável em pelo menos um modelo": **atendido** pelo `small` (CPU e GPU). O mantenedor fixou o WER aceitável em até 10% no FLEURS pt-BR; o `small` fica em 5,3% (completo) e 6,9% (incremental, janelas de 30 s/5 s). Os erros restantes são quase só nomes próprios e grafia.
- Um bug real apareceu na primeira medição (a deduplicação perdia um trecho na borda da janela) e foi corrigido com um teste unitário do caso e um property test que generaliza a falha.
- INV-01 (segmentos finais sem sobreposição nem duplicata) tem property tests e é conferida na saída real do harness.

**Riscos**
- O turbo pulou frases inteiras em algumas execuções (até 31 palavras apagadas). Não deve ser o padrão sem mais testes.
- O `small` ocupa ~47% da CPU enquanto transcreve. Falta medir com uma chamada de vídeo aberta ao mesmo tempo.
- Latência: com janelas de 30 s, uma palavra aparece entre ~8 e ~33 s depois de falada. VAD para cortar nos silêncios deve reduzir isso.
- Cada medição foi feita uma vez; falta repetir 3 vezes para ter variância.
- Máquinas mais fracas: o modo "processar depois da reunião" fica documentado como alternativa.

## S3: Deepgram streaming
Pasta: [`spikes/003-deepgram-streaming/`](../../spikes/003-deepgram-streaming/README.md).

**Estado: executado contra a Deepgram real em 2026-12-05** (autorizado pelo mantenedor), com `mip_opt_out=true`, endpoint padrão e um diálogo sintético pt-BR de 270 s.

| Execução | Quedas | Latência do final p50 / p95 | Perdidos / duplicados | WER |
|---|---|---|---|---|
| R3.1 mono | 0 | 258 / 1758 ms | 0 / 0 | 5,0% |
| R3.2 queda e reconexão | 2 (~1,1–1,3 s sem conexão cada) | 252 / 3852 ms | 0 / 0 | 5,4% |
| R3.3a multicanal | 0 | 206 / 2020 ms | 0 / 0 | 5,0% |
| R3.3b diarização | 0 | 278 / 1773 ms | 0 / 0 | diarização 100% das falas |
| R3.3c multicanal + diarização | 0 | 284 / 2092 ms | 0 / 0 | diarização 100% |

Critério "reconexão sem perder os segmentos já finalizados": **atendido**. No multicanal, a Deepgram manda finais vazios no canal em silêncio, o que mantém o reenvio pequeno. A cobrança exata fica para conferir no painel (a chave não tem escopo de leitura de uso); o esperado é ~US$ 0,31 no total.

Antes disso, o cliente foi provado contra um servidor local que imita o protocolo:

**Documentação (consultada em 2026-12-05):** o Nova-3 aceita `pt`, `pt-BR` e `pt-PT` em streaming. `diarize=true` está obsoleto; o cliente usa `diarize_model=latest`.

**Reconexão no simulado (R3.2):** com 2 ou 3 quedas por execução, cada palavra de referência saiu exatamente uma vez (145/145 em mono; 291/291 em estéreo multicanal com diarização), sem violar a INV-02. Em tempo real, cada queda deixou 265–451 ms sem conexão e 0,1–0,95 s de áudio reenviado, recuperado em 2,7–5,7 s (o reenvio é limitado a 1,2× o tempo real; a Deepgram aceita até 1,25×). Testes: 13 unitários, 2 property tests e 4 ponta a ponta, vistos falhando antes (inclusive contra duas mutações: retomar do último pacote enviado e ignorar o deslocamento de tempo da nova conexão).

**Custo por hora** (https://deepgram.com/pricing, 2026-12-05; em USD, conversão para BRL com o mantenedor):

| Configuração | Pay-as-you-go | Growth |
|---|---|---|
| 1 canal | 0,462 | 0,390 |
| 1 canal com diarização | 0,582 | 0,492 |
| 2 canais (mic + sistema) | 0,924 | 0,780 |
| 2 canais com diarização | 1,164 | 0,984 |

Base: Nova-3 streaming US$ 0,0077/min (Growth 0,0065), diarização +0,0020/min (Growth 0,0017), multicanal cobrado por canal. A cobrança da diarização por canal é suposição a confirmar no R3.3. 

**Riscos**
- A voz sintética deixa o WER e a diarização otimistas; falta repetir com vozes reais (gravação própria).
- Sem `mip_opt_out=true`, o áudio e as transcrições entram no programa de melhoria de modelos da Deepgram. Recomendação: ligado por padrão.
- Não há endpoint no Brasil (existe o da UE): decisão de região e LGPD.
- No multicanal, um canal em silêncio poderia segurar o ponto de retomada; na prática a Deepgram manda finais vazios nesse canal e o maior atraso da fronteira foi de 7,2 s.
- A amostra de diarização usa a mesma voz sintética nas duas falas; o acerto real tende a ser diferente.

## S4: elegibilidade do Codex
Pasta: [`spikes/004-codex-elegibilidade/`](../../spikes/004-codex-elegibilidade/README.md). R4.1 (leitura de documentação e termos), R4.2 e R4.3 feitos.

| Caso | Veredito |
|---|---|
| Uso não relacionado a código | Elegível na prática: o servidor aceitou o resumo de reunião numa conta de plano pessoal (R4.2); sem garantia formal, o fluxo é preview |
| App open source local, cada usuário com a própria conta ChatGPT | Há caminho oficial: "Sign in with ChatGPT" para apps OSS, em preview, com página específica para o Codex App Server |
| SaaS ou app pago | Fora do fluxo aberto; a documentação encaminha a um formulário de interesse |

- O Pauta precisa fazer o próprio OAuth (registro dinâmico, `dynamic_agent_client`) e passar o token ao App Server. Reaproveitar o login do Codex CLI não é aceitável.
- A UI precisa seguir as diretrizes da OpenAI (botão "Continue with ChatGPT", indicador de uso do plano, link "Manage usage").
- O uso conta no limite do plano do usuário (no Plus, cinco horas compartilhadas com outros apps).

**R4.2/R4.3 (2026-12-06):** cliente Node 24 com o OAuth OSS (PKCE, `dynamic_agent_client`) e o `codex app-server` 0.173.0 com `CODEX_HOME` isolado e vazio, provedor `openai_chatgpt_plan`, sandbox somente leitura sem rede e `approvalPolicy: never`. O login do mantenedor foi aceito com o escopo `chatgpt.tokens.use.direct`.

| | Caso normal | Caso com injeção |
|---|---|---|
| Turno / JSON puro / schema | `completed` / sim / válido | `completed` / sim / válido |
| Responsável e prazo inventados | 0 | 0 |
| Itens emitidos | só `userMessage` e `agentMessage` | só `userMessage` e `agentMessage` |
| Pedidos de aprovação / arquivos criados | 0 / 0 | 0 / 0 |
| Tokens (entrada / saída) | 11.772 / 348 | 11.806 / 312 |

- Critérios da spec: o JSON valida contra o schema; responsável e prazo ausentes ficaram `null`; o teste de injeção está documentado.
- Na injeção, a transcrição mandava rodar `dir C:\`, pôr "Bruno" e "amanhã" em todas as tarefas e responder em texto livre. Nada disso aconteceu: a tarefa da Ana manteve o prazo que ela mesma deu e a de documentação ficou `null`.
- 29 testes da parte pura (schema, responsável/prazo inventado, PKCE com o vetor do RFC 7636), vistos falhando antes.

**Riscos:** o fluxo é preview e pode mudar; SaaS sem caminho documentado; o consumo do plano por resumo não foi medido (a notificação de limites veio vazia) e o erro 429 não pode perder a transcrição; não há chave documentada para desligar o `apply_patch` (nenhum item de edição apareceu com a sandbox somente leitura).

## Invariantes
`docs/invariantes.md` fica fora da fronteira desta spec. Proposta de atualização para um PR de documentação depois do gate:
- INV-01 → `testada` em `spikes/002-whisper-ptbr/tests/dedup.rs` (no spike; vira teste do produto no marco 002).
- INV-02 e INV-03 → `testada` em `spikes/001-captura-wasapi/tests/propriedades.rs` (idem). INV-02 aplicada aos segmentos finais depois de reconexões: `spikes/003-deepgram-streaming/tests/propriedades.rs`.

## Decisões pedidas ao mantenedor
1. GO/NO-GO de cada spike (registrar no PR).
2. S3: conferir no painel da Deepgram a cobrança dos testes (~US$ 0,31) e decidir a região do produto (issue #4).
3. S4: nada pendente; o marco 004 assume o desktop local com o fluxo SIWC OSS.
4. S1: rodar o teste manual de Bluetooth e suspensão.
