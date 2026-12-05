# Roadmap

Cada marco é uma **fatia vertical**: atravessa todas as camadas que toca, funciona sozinho e pode ser demonstrado. A infraestrutura (monorepo, CI, banco) entra no marco que precisa dela, não antes. A spec de cada marco fica em `.specs/NNN-nome/`.

As estimativas não são compromisso de entrega. A previsão inicial é de 8 a 10 semanas para um MVP enxuto no Windows; colaboração, robustez offline e diarização podem aumentar esse prazo.

| # | Marco | O que dá para demonstrar | Depende de |
|---|---|---|---|
| 001 | **Spikes + gate GO/NO-GO** | Quatro provas técnicas reproduzíveis: captura WASAPI, Whisper.cpp em português, Deepgram streaming e elegibilidade do Codex | — |
| 002 | **Esqueleto andante** | Gravar uma reunião no Windows, transcrever com o Whisper local, ver a transcrição ao vivo e reabrir depois de reiniciar. Monorepo, CI e `pnpm verify` entram aqui, só o necessário | 001 (GO) |
| 003 | **Deepgram** | Escolher a nuvem no onboarding e transcrever ao vivo pelo mesmo contrato, com reconexão e aviso de lacunas | 002 |
| 004 | **Resumo com o Codex** | Encerrar a reunião e receber o resumo, as decisões e as tarefas com evidências, revisáveis antes de confirmar; templates | 002, 001 (Codex elegível) |
| 005 | **API, auth e workspaces** | Entrar, criar um workspace, sincronizar o histórico e compartilhar uma reunião com um membro | 002 |
| 006 | **Busca e chat** | Perguntar sobre uma ou várias reuniões e receber uma resposta com citação e timestamp, respeitando as permissões | 004, 005 |
| 007 | **Automações** | Uma regra cria tarefas no ClickUp ou dispara um webhook depois da aprovação, com histórico e idempotência | 004, 005 |
| 008 | **MCP somente leitura** | Um cliente MCP consulta reuniões, decisões e tarefas com escopo por usuário | 006 |
| 009 | **Piloto Octanis** | Instalador assinado, dashboard web e uso real na Octanis por 2 semanas | anteriores |

003, 004 e 005 podem andar em paralelo depois do 002, desde que as fronteiras de arquivos estejam definidas.
