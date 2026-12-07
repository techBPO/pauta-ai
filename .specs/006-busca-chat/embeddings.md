# Avaliação de embeddings locais em pt-BR

Decisão aprovada em 07/12/2026 para a [issue #6](https://github.com/techBPO/pauta-ai/issues/6). **Adotar `sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2` em QUInt8 como primeiro modelo da busca semântica.** A variante teve Recall@5 de 84,8%, vetores de 384 dimensões e p95 de 4,53–5,13 ms neste corpus. A licença declarada é Apache-2.0.

## Método

- [Corpus fixo](../../bench/006-embeddings/corpus.json) com 32 trechos sintéticos, 23 perguntas respondíveis, das quais duas exigem dois trechos, e cinco perguntas sem resposta. As referências esperadas foram definidas antes da execução. Os trechos incluem distrações tematicamente parecidas. O corpus usado nas medições de latência tinha SHA-256 `fb71901aa1c8870a8a8ab0ea10ce0ac4032284c4c3579fcb40f6277df025f4f3`. O Biome alterou apenas a formatação e gerou o SHA-256 `030b6a07d0515b8ccd3be0367ce2e2ad722b9af986ea7693fd82e9277f00a41e`. A terceira execução confirmou o mesmo ranking e os mesmos cossenos nos seis pares.
- Duas execuções de cada par modelo e precisão no Windows 11, AMD Ryzen 5 5500 com 6 núcleos e 12 threads lógicas, ONNX Runtime CPU com quatro threads intra-op e uma inter-op. Cada execução fez um aquecimento e 84 consultas medidas. A consulta mede tokenização, inferência de uma pergunta e ranking cosseno exato sobre os 32 vetores já calculados. O lote inicial mede a vetorização dos 32 trechos em sessão já inicializada. O pico de memória inclui o processo inteiro. Os rankings e os cossenos arredondados a quatro casas coincidiram entre as duas execuções de cada par.
- Recall@5 é a fração média dos trechos de referência encontrados nas cinco primeiras posições, por pergunta respondível. MRR@5 dá mais peso ao primeiro trecho correto quando ele aparece mais cedo. A coluna “Todas as fontes” exige recuperar os dois trechos para as perguntas com duas referências.
- Cada candidato usa o ONNX FP32 publicado no repositório do modelo, com revisão, tamanho e SHA-256 fixados no [script](../../bench/006-embeddings/benchmark.py). Para a rodada quantizada, o mesmo ONNX Runtime gera QUInt8 dinâmico por tensor, sem faixa reduzida, em `MatMul` e `Gather`. A comparação mantém o esquema comum entre os modelos e usa as bases FP32 para observar o efeito da quantização. Os dois modelos E5 usam `query: ` e `passage: ` e média dos tokens válidos. MiniLM usa a mesma estratégia de pooling, entrada sem prefixo e limite de 128 tokens. Nenhuma entrada do corpus foi truncada. O script normaliza todos os vetores para medir cosseno pelo produto escalar. [Documentação ONNX Runtime](https://onnxruntime.ai/docs/performance/model-optimizations/quantization.html)

## Resultados com quantização QUInt8 comum

| Modelo | Licença declarada | Dimensão | Pesos + tokenizer | Recall@5 | MRR@5 | Todas as fontes | Primeira posição |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: |
| [multilingual-e5-small](https://huggingface.co/intfloat/multilingual-e5-small/tree/614241f622f53c4eeff9890bdc4f31cfecc418b3) | MIT | 384 | 128,9 MiB | 80,4% | 0,659 | 18/23 | 13/23 |
| [paraphrase-multilingual-MiniLM-L12-v2](https://huggingface.co/sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2/tree/e8f8c211226b894fcb81acc59f3b34ba3efd5f42) | Apache-2.0 | 384 | **121,4 MiB** | **84,8%** | 0,732 | **19/23** | 14/23 |
| [multilingual-e5-base](https://huggingface.co/intfloat/multilingual-e5-base/tree/d128750597153bb5987e10b1c3493a34e5a4502a) | MIT | 768 | 281,6 MiB | **84,8%** | **0,819** | **19/23** | **18/23** |

| Modelo | Consulta p50 | Consulta p95 | Lote inicial de 32 trechos | Pico de memória residente |
| --- | ---: | ---: | ---: | ---: |
| multilingual-e5-small | 4,15–4,25 ms | 5,79–5,93 ms | 127–141 ms | 526–527 MiB |
| paraphrase-multilingual-MiniLM-L12-v2 | 3,56–4,04 ms | 4,53–5,13 ms | 122–137 ms | 527–528 MiB |
| multilingual-e5-base | 10,53–17,33 ms | 13,04–24,90 ms | 438–725 ms | 770 MiB |

O MiniLM teve o mesmo Recall@5 do E5-base quantizado com menos memória e latência. O E5-base colocou a primeira fonte correta em primeiro lugar mais vezes. Para a fatia de busca híbrida, o MiniLM é o candidato inicial com menor custo de execução a ser validado na implantação.

## Referência FP32

| Modelo | Pesos + tokenizer | Recall@5 | MRR@5 | Consulta p95 | Pico de memória residente |
| --- | ---: | ---: | ---: | ---: | ---: |
| multilingual-e5-small | 464,8 MiB | 89,1% | 0,764 | 7,59–9,65 ms | 1.134 MiB |
| paraphrase-multilingual-MiniLM-L12-v2 | 457,2 MiB | 82,6% | 0,710 | 8,38–8,82 ms | 1.135–1.136 MiB |
| multilingual-e5-base | 1.074,9 MiB | 89,1% | 0,870 | 25,40–28,13 ms | 2.111 MiB |

## Limites

O MiniLM quantizado deixou fontes de fora em `q04`, `q12`, `q13` e `q23`. Em `q28`, a proposta de parcelamento apareceu em primeiro lugar com cosseno de 0,6556, mas não informava a taxa de juros alternativa. Cosseno mede semelhança. A suficiência da evidência é um critério do chat e deve ser testada separadamente conforme a [Spec 006](spec.md).

Com 23 perguntas respondíveis e 32 segmentos curtos, a comparação serve para escolher um candidato inicial. Diferenças de poucos acertos podem mudar em outro corpus. Na fatia semântica, verificar trechos que ultrapassem 128 tokens e medir busca híbrida, concorrência e compatibilidade na CPU Linux de destino. A latência observada no Windows é do encoder com ranking em memória.

Os cards do E5 e do MiniLM declaram licenças permissivas. Se os pesos forem redistribuídos, preservar os avisos e as condições da licença correspondente. A avaliação baixou os pesos para cache temporário e não os adiciona ao Git.

## Reproduzir

Os [comandos de reprodução](../../bench/006-embeddings/README.md) geram um JSON com versões, artefato e seu SHA-256, métricas e cinco primeiros resultados por pergunta.
