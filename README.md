# Pauta

Assistente de reuniões AI-native, open source e sem bot.

O Pauta captura o áudio do microfone e do sistema direto no seu computador, sem colocar um bot na chamada. Ele transcreve localmente com Whisper.cpp ou na nuvem com Deepgram, gera resumo, decisões e tarefas com evidências da transcrição e transforma tudo em ações (ClickUp, webhooks, MCP) com aprovação humana.

> **Status:** pré-alfa. Estamos na [Spec 001](.specs/001-spikes/spec.md): provas técnicas antes de construir o produto. Ainda não há nada para instalar.

## Princípios
- **Sem bot:** captura local via WASAPI (Windows primeiro).
- **Local-first:** a transcrição pode rodar 100% offline; nada vai para a nuvem sem escolha explícita.
- **Sem inventar:** responsáveis, prazos e decisões só aparecem quando estão na transcrição.
- **Self-hosted:** API, banco e workers rodam na sua infraestrutura.

## Documentos
- [PRD](docs/PRD.md): o que o produto é.
- [Roadmap](ROADMAP.md): a ordem de entrega, em marcos verticais.
- [Invariantes](docs/invariantes.md): o que o sistema nunca pode quebrar.
- [AGENTS.md](AGENTS.md) e [CONTRIBUTING.md](CONTRIBUTING.md): como contribuir (pessoas e agentes de IA).

## Licença
[AGPL-3.0](LICENSE).
