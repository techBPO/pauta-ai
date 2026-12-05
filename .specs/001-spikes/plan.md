# Plano da Spec 001: spikes

Quatro fatias independentes, uma por spike. Cada fatia só escreve dentro da própria pasta; o consolidado fica em `evidencias.md`.

| Fatia | Pasta (fronteira de arquivos) | Roda em | Linguagem | Estado inicial |
|---|---|---|---|---|
| S1 captura WASAPI | `spikes/001-captura-wasapi/` | Windows | Rust | liberada |
| S2 Whisper.cpp pt-BR | `spikes/002-whisper-ptbr/` | Windows (hardware alvo) | Rust + binários oficiais do whisper.cpp | liberada |
| S3 Deepgram streaming | `spikes/003-deepgram-streaming/` | Windows ou Linux | Rust | **aguardando chave** (sem conta nem gasto até o ok do mantenedor) |
| S4 elegibilidade do Codex | `spikes/004-codex-elegibilidade/` | Windows ou Linux | leitura de docs; sessão local só se elegível | liberada (para no R4.1 se a resposta for não ou ambígua) |
| Consolidação | `.specs/001-spikes/evidencias.md` | — | — | depois das fatias |

## Regras comuns
- Nada fora de `spikes/` e `.specs/001-spikes/`.
- Versões fixadas: `rust-toolchain.toml` e `Cargo.lock` em cada spike Rust; binários e modelos baixados por script, com SHA-256 conferido.
- Áudio, modelos e saídas grandes ficam fora do Git (`*.wav` e `models/` já estão no `.gitignore`). Os scripts geram ou baixam as amostras.
- Amostras de áudio: voz sintética (TTS pt-BR do Windows) ou dados públicos com licença documentada. Nunca reunião com terceiros.
- Cada README traz: objetivo, pré-requisitos, comandos exatos, versões, resultados medidos (com data e hardware) e o que ficou pendente.

## Ordem
1. S1, S2 e a leitura do S4 em paralelo.
2. S3: código pronto para rodar com `DEEPGRAM_API_KEY`, sem execução.
3. `evidencias.md` com a recomendação GO/NO-GO por spike.
4. PR contra `main` com revisão independente; a decisão GO/NO-GO é do mantenedor, registrada no PR.

## Testes manuais que dependem do mantenedor
- S1: fone Bluetooth e suspensão do Windows durante a gravação (passos no README do S1).
- S3: execução com a chave, depois do ok.
