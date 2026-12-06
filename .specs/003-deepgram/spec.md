# Spec 003: transcrição na nuvem com Deepgram Nova-3

**GOAL:** permitir que o usuário escolha explicitamente a **Deepgram Nova-3 (nuvem)** no onboarding ou nos ajustes usando sua própria API key (salva no cofre do Windows), transcrever reuniões ao vivo em pt-BR pelo mesmo contrato e fluxo do marco 002, com reconexão automática sem perder segmentos finais, aviso de lacunas de rede e contabilização de duração faturável.

**DONE MEANS:**
- Usuário pode escolher entre **Whisper local (`small`)** e **Deepgram Nova-3 (nuvem)** no onboarding e nos Ajustes, com aviso explícito de que na nuvem o áudio sai do dispositivo.
- API key da Deepgram armazenada exclusivamente no cofre do sistema operacional (Windows Credential Manager / DPAPI), nunca em SQLite, JSON em disco ou logs (**INV-12**).
- Cliente WebSocket Deepgram Nova-3 (`apps/desktop/src-tauri/src/stt/deepgram.rs`) integrado à sessão de gravação pelo mesmo fluxo de eventos da UI, com `mip_opt_out=true` por padrão, multicanal (microfone + sistema em canais separados), `KeepAlive`, `CloseStream`, diarização opcional (`diarize_model=latest`), região configurável (`us` / `eu`, ligada à issue #4), reconexão com backoff e reenvio limitado a ≤ 1,2× tempo real sem perder nem duplicar finais (**INV-02**), e emissão/persistência de lacunas de rede (**INV-03**).
- Duração faturável contabilizada por reunião e exibida no detalhe.
- Garantia testada de que **nada vai para a nuvem sem escolha explícita** e de que não existe fallback automático de local para nuvem (**INV-04**).
- Todos os testes automatizados (unitários, integração contra servidor WebSocket simulado, `proptest`, `fast-check` e UI) passam no `pnpm verify` sem chamar a API real da Deepgram.

**NEVER:**
- Enviar áudio ou texto para a Deepgram quando o provedor escolhido for `local_whisper`, ou trocar automaticamente de local para nuvem em caso de falha (**INV-04**).
- Salvar API key da Deepgram em texto plano no SQLite, em arquivo de configuração ou em logs (**INV-12**).
- Desligar `mip_opt_out=true` por padrão.
- Chamar a API real da Deepgram durante `pnpm verify` ou no CI (usar sempre servidor WebSocket local simulado nos testes automatizados).
- Mexer em código dos marcos futuros: Codex/resumo (004), API/auth/workspaces (005), busca/chat (006), automações (007), MCP (008).

---

## 1. Requisitos de contratos e dados

- **R1.1** Estender `@pauta/shared` e o storage SQLite local com:
  - `SttProvider`: `"local_whisper" | "deepgram"` (padrão `"local_whisper"`).
  - `DeepgramRegion`: `"us" | "eu"` (padrão `"us"`, configurável conforme issue #4).
  - `CaptureGapKind`: incluir `"network_drop"` para lacunas provocadas por queda/reconexão da Deepgram.
  - `Meeting`: registrar `sttProvider` e `billableDurationMs` (duração de áudio efetivamente transmitido por canal, 0 para local).
- **R1.2** Migration idempotente no SQLite (`PRAGMA user_version`) adicionando `stt_provider` e `billable_duration_ms` à tabela `meetings` sem quebrar bancos criados no marco 002.

---

## 2. Cliente Deepgram streaming e cofre de credenciais (Rust / Tauri)

Portar e endurecer o cliente validado no Spike S3 (`spikes/003-deepgram-streaming/`) para `apps/desktop/src-tauri/`:

- **R2.1 (Cofre de credenciais):** salvar, ler, verificar presença e remover a API key da Deepgram no cofre do sistema operacional (Windows Credential Manager / DPAPI; backend em memória para testes). A chave nunca trafega de volta para o frontend depois de salva (a UI recebe apenas `hasApiKey: boolean`) e nunca entra em logs (**INV-12**).
- **R2.2 (Streaming WebSocket Nova-3):**
  - Endpoints: `wss://api.deepgram.com/v1/listen` (`us`) ou `wss://api.eu.deepgram.com/v1/listen` (`eu`).
  - Parâmetros padrão: `model=nova-3`, `language=pt-BR`, `encoding=linear16`, `sample_rate=16000`, `channels=2`, `multichannel=true`, `interim_results=true`, `endpointing=300`, `utterance_end_ms=1000`, `smart_format=true`, `mip_opt_out=true`, e `diarize_model=latest` quando diarização estiver ativada.
  - Autenticação via cabeçalho `Authorization: Token <chave>`.
  - Canal 0 = microfone (`microphone`), Canal 1 = loopback (`system`); mapeia `speaker` para `speakerId` quando diarização estiver ativa.
- **R2.3 (Reconexão, `KeepAlive`, `CloseStream` e lacunas INV-03):**
  - Enviar `{"type":"KeepAlive"}` a cada 5 s de silêncio para evitar `NET-0001`.
  - Em queda de rede, 429 ou 5xx: reconectar com backoff exponencial, bufferizar áudio durante a queda (com limite de segurança de memória) e reenviar a no máximo 1,2× o tempo real, ajustando o offset temporal para manter timestamps monotônicos (**INV-02**) sem duplicar nem perder finais já recebidos.
  - Se o buffer estourar ou a queda impedir recuperação de trecho, registrar e emitir `CaptureGap` com `kind: "network_drop"` (**INV-03**).
  - Erros permanentes de handshake (400–404, chave inválida, sem saldo): não fazer retry infinito; falhar a etapa `transcription` com mensagem clara e sem perder segmentos já salvos.
  - Ao encerrar: enviar `{"type":"CloseStream"}`, aguardar `Metadata` e fechamento limpo.
- **R2.4 (Duração faturável):** contabilizar em `billable_duration_ms` o tempo de áudio enviado (considerando os canais enviados e eventuais reenvios após reconexão) e persistir na reunião.
- **R2.5 (Isolamento de provedor — INV-04):** quando a sessão for iniciada com `local_whisper`, nenhuma conexão de rede é aberta e o módulo Deepgram nem é instanciado.

---

## 3. Interface desktop (extensão do Design System)

Manter 100% a linguagem visual de [`docs/DESIGN.md`](../../docs/DESIGN.md) (17 tokens WCAG AA, Light/Dark, sidebar fixa, pill flutuante):

- **R3.1 (Onboarding — Passo 3):** permitir escolher entre:
  - **Local (Whisper `small`):** grátis, 100% offline após download (~488 MB + SHA-256).
  - **Nuvem (Deepgram Nova-3):** exige API key própria do usuário, exibe aviso claro de que o áudio é enviado para o servidor da Deepgram (`mip_opt_out=true` ativo por padrão), seletor de região (`EUA` / `UE`) e opção de diarização.
- **R3.2 (Ajustes):** trocar provedor padrão (`Local` ↔ `Deepgram`), cadastrar/substituir/remover API key (campo password, nunca reexibe a chave salva), escolher região (`EUA` / `UE`) e ativar/desativar diarização.
- **R3.3 (Captura ativa e Pill):**
  - Exibir badge discreto do provedor ativo (`Local` ou `Deepgram`).
  - Exibir texto parcial em tempo real (itálico `--text-muted`) e substituir pelo segmento final quando `final: true`.
  - Exibir aviso discreto durante reconexão (`Reconectando à Deepgram…`) e alerta de lacuna de rede (`network_drop`) no banner, na linha do tempo e na pill (**INV-03**).
  - Exibir `speakerId` (ex.: `Remoto · Falante 1`) quando diarização estiver ativa.
- **R3.4 (Detalhe da reunião):** mostrar provedor utilizado e duração faturável estimada quando a reunião usou Deepgram.

---

## 4. Critérios de aceite

1. `pnpm verify` verde localmente e no CI (Linux + Windows + desktop smoke), sem nenhuma chamada à internet.
2. Testes contra servidor WebSocket local simulado provam: streaming multicanal (`microphone` + `system`), parciais e finais, `mip_opt_out=true` na query string, reconexão com 2 quedas sem perder nem duplicar finais (**INV-02**), e emissão de `network_drop` quando o buffer estoura (**INV-03**).
3. Teste garante que com `local_whisper` selecionado nenhuma conexão Deepgram é aberta (**INV-04**) e que a API key nunca aparece em logs ou SQLite (**INV-12**).
4. Testes de UI provam escolha de provedor no onboarding e nos Ajustes, bloqueio ao tentar usar Deepgram sem API key, exibição de parciais/finais e exibição de lacunas `network_drop`.
