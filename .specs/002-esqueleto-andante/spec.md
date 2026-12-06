# Spec 002: esqueleto andante

**GOAL:** gravar uma reunião no Windows sem bot, transcrever ao vivo com o Whisper.cpp local (`small`), ver a transcrição separada entre microfone e áudio do sistema, e reabrir a reunião intacta depois de reiniciar o aplicativo — com monorepo, CI e `pnpm verify` funcionando.

**DONE MEANS:**
- Monorepo configurado (`pnpm`, Turborepo, Biome, TypeScript, Vitest, Cargo) com `pnpm verify` verde e CI no GitHub Actions (incluindo build/smoke no Windows).
- App desktop Tauri + React + Rust (`apps/desktop/`) grava microfone e loopback WASAPI em streams separados, transcreve localmente com Whisper.cpp (`small`) sem depender de internet após o download do modelo, persiste reuniões e segmentos em SQLite local e reabre o histórico após reiniciar.
- As telas do marco 002 e a pill flutuante de gravação implementadas com Tailwind + componentes **free** do Arc UI (`uiarc.dev`, registry `@uiarc`), seguindo [`docs/DESIGN.md`](../../docs/DESIGN.md) e o design aprovado antes da codificação da camada visual.
- Invariantes INV-01, INV-02, INV-03, INV-06 e INV-12 cobertas por testes no código de produto (com `docs/invariantes.md` atualizado) e INV-04 garantida pela ausência de envio de áudio/texto à nuvem.
- Pendências carregadas da Spec 001 executadas e registradas: teste manual de Bluetooth e suspensão no Windows, e medição de latência/CPU com chamada de vídeo aberta.

**NEVER:**
- Código dos marcos futuros: Deepgram (003), Codex/resumo/templates (004), API Fastify/PostgreSQL/Redis/auth/workspaces/sync (005), busca/RAG/chat (006), automações/ClickUp/webhooks (007), MCP (008), instalador assinado (009).
- Componentes pagos (Arc Pro), serviços pagos, 9router ou n8n.
- Enviar áudio ou transcrição para qualquer servidor externo (a única chamada de rede permitida neste marco é o download explícito do modelo Whisper com verificação de SHA-256).
- Logar texto de transcrição ou manter áudio bruto gravado em disco após a finalização da transcrição (descarte automático por padrão).
- Alterar arquivos de CI/verificação (`.github/**`, `biome.json`, `turbo.json`, script `verify`) no mesmo PR de código de produto.
- Commitar áudio real de reunião com terceiros ou segredos no Git.

---

## 1. Estrutura do monorepo e verificação

Criar apenas as pastas necessárias para o marco 002 (PRD §3):

```text
apps/
  desktop/          # React + Vite + TypeScript + src-tauri (Rust)
packages/
  shared/           # contratos, tipos, máquina de estados de Meeting e schemas
  transcription/    # interface TranscriptionProvider, deduplicação e regras puras
.github/
  workflows/        # CI (verify + smoke/build desktop no Windows)
```

### Requisitos de infra (PR próprio, separado do código de produto)
- **R0.1** Workspace `pnpm` + `Turborepo` + `Biome` (lint e formatação) + TypeScript strict.
- **R0.2** Comando `pnpm verify` na raiz rodando: Biome, typecheck, Vitest (incluindo property tests com `fast-check`) e `cargo test` (incluindo property tests com `proptest`). Testes de integração PostgreSQL/Redis ficam para o marco 005.
- **R0.3** CI no GitHub Actions executando `pnpm verify` em PRs e `main`, mais build/smoke do `apps/desktop` em runner Windows.

---

## 2. Captura WASAPI e transcrição local (Rust / Tauri)

Portar e endurecer as provas da Spec 001 (S1 e S2) para código de produto dentro de `apps/desktop/src-tauri/` (ou crates locais no workspace Cargo).

### Captura de áudio
- **R1.1** Capturar microfone (dispositivo escolhido pelo usuário) e loopback da saída padrão em streams separados, normalizados para 16 kHz mono, com timestamps alinhados pelo QPC de cada pacote (nunca por fator fixo).
- **R1.2** Listar dispositivos de entrada disponíveis no Windows para seleção explícita na UI, com leitura simples de nível de sinal para evitar selecionar cabos virtuais silenciosos por engano.
- **R1.3** Suportar ciclo de vida completo: iniciar, pausar, retomar e encerrar.
- **R1.4** Detectar e registrar toda lacuna (`DISCONTINUITY`, `TIMESTAMP_ERROR`, troca de dispositivo, queda/reabertura de stream), emitindo evento estruturado para a UI e persistindo o registro na reunião (INV-03).
- **R1.5** Tratar troca de dispositivo de saída, conexão/desconexão de fone Bluetooth e suspensão/retomada do Windows sem travar o app nem perder os segmentos já gravados. Avaliar loopback por processo como melhoria opcional caso a troca de saída deixe o app da reunião no dispositivo antigo.
- **R1.6** Descartar buffers temporários de áudio por padrão assim que a transcrição final da reunião terminar (ou ao cancelar/excluir).

### Transcrição local (Whisper.cpp)
- **R2.1** Implementar o contrato lógico `TranscriptionProvider` (PRD §4) para o motor local Whisper.cpp, emitindo `TranscriptSegment` com `id`, `startMs`, `endMs`, `text`, `source` (`microphone` | `system`), `final`.
- **R2.2** Baixar o modelo padrão `small` sob demanda (com progresso e retomada/retry) e validar obrigatoriamente o SHA-256 antes de disponibilizá-lo para uso. Após instalado, captura e transcrição funcionam 100% sem internet (INV-04).
- **R2.3** Transcrever incrementalmente em janelas sobrepostas com deduplicação por palavra (INV-01), garantindo que segmentos finais não se sobreponham nem se dupliquem e que timestamps sejam monotônicos com `startMs ≤ endMs` (INV-02).
- **R2.4** Avaliar/aplicar VAD para corte em silêncios e redução da latência percebida (pendência do S2), mantendo WER ≤ 10% no FLEURS pt-BR.
- **R2.5** Oferecer fallback explícito "processar após encerrar" caso o usuário opte por poupar CPU durante a chamada (ou se o hardware não sustentar tempo real).

---

## 3. Persistência local e estados da reunião

- **R3.1** Persistir reuniões, segmentos finais e registros de lacuna em SQLite local no diretório de dados do aplicativo (via Tauri/Rust).
- **R3.2** Implementar a máquina de estados de `Meeting.status` para o escopo do marco 002:
  `draft → recording ⇄ paused → finalizing → transcribed`, além de `failed` guardando a etapa onde ocorreu a falha e permitindo retentativa sem perder segmentos já salvos (INV-06).
- **R3.3** IDs gerados localmente (ex.: ULID/UUIDv7) já preparados para sincronização idempotente no marco 005.
- **R3.4** Fechar e reabrir o aplicativo recupera integralmente a lista de reuniões, segmentos, timestamps e lacunas. Se o app fechar inesperadamente durante uma gravação, ao reabrir a reunião aparece marcada de forma recuperável (sem sumir nem corromper o banco).
- **R3.5** Excluir uma reunião remove permanentemente do SQLite a reunião, seus segmentos, registros de lacuna e quaisquer buffers temporários associados.
- **R3.6** Logs do aplicativo nunca contêm texto de transcrição nem dados sensíveis (INV-12).

---

## 4. Interface: telas, componentes e estados (referência para design)

### Diretrizes de UI
- **Stack:** React + Vite + TypeScript + Tailwind CSS + componentes **free** do **Arc UI (`uiarc.dev`, registry `@uiarc`)** (com base `shadcn/ui` onde necessário). Nenhum componente pago (Arc Pro).
- **Design System:** [`docs/DESIGN.md`](../../docs/DESIGN.md) — tema claro e escuro seguindo o Windows, neutros quentes com CTA principal em Carvão/Tinta, cor reservada para semântica (vermelho = gravando/erro, âmbar = lacuna/pausa, verde = verificado), tipografia Geist + Geist Mono e símbolo "Pauta + ponto".
- **Shell:** sidebar fixa à esquerda (lista de reuniões + botão `Nova reunião` + `Ajustes`) e área principal à direita (captura ativa ou detalhe da reunião).
- **Ordem de trabalho:** o layout visual das telas e da pill flutuante abaixo será montado e aprovado no canvas de design antes da implementação final da camada de UI. As fatias de infra, captura, Whisper e SQLite podem avançar em paralelo.

### Tela 1 — Primeiro uso (Onboarding em wizard de 3 passos)
Exibida apenas enquanto o consentimento não foi aceito ou o modelo padrão `small` não está instalado e verificado. Fluxo passo a passo (1 etapa por tela, com `Voltar` e `Avançar`):

1. **Passo 1 — Consentimento:** informa claramente que o loopback captura todo o áudio do sistema (não só o app da reunião) e que o usuário deve avisar os participantes. Checkbox explícito obrigatório para habilitar `Avançar`.
2. **Passo 2 — Microfone:** lista dispositivos de entrada do Windows + indicador visual de nível de áudio ao falar, para confirmar que o microfone certo está ativo (evitando cabos virtuais mudos).
3. **Passo 3 — Modelo `small`:**
   - *Não baixado:* explica tamanho aproximado (~488 MB) e que tudo roda localmente após o download; botão para baixar.
   - *Baixando:* barra de progresso (%, MB) e opção de cancelar.
   - *Verificando integridade:* checagem do SHA-256.
   - *Erro de rede ou checksum inválido:* mensagem clara + botão de tentar novamente (nunca usar arquivo corrompido).
   - *Pronto:* confirmação de modo offline disponível e acesso ao app.

### Tela 2 — Reuniões (Sidebar fixa + estado inicial)
Estrutura principal após o onboarding.

Estados obrigatórios:
1. **Lista vazia:** orientação curta na área principal e botão principal "Nova reunião".
2. **Lista populada (sidebar):** reuniões ordenadas da mais recente para a mais antiga, exibindo título, data/hora, duração, status (`Transcrita`, `Finalizando`, `Falha`, `Interrompida`) e indicador discreto se houve lacunas registradas.
3. **Ações por item:** selecionar para abrir o detalhe na área principal; excluir reunião (com confirmação).
4. **Ações globais:** botão "Nova reunião" no topo da sidebar e acesso rápido a ajustes no rodapé (trocar microfone padrão, tema claro/escuro/sistema, ver status/caminho do modelo `small`).

### Tela 3 — Captura ativa (área principal)
Exibida à direita durante a preparação e gravação.

Estados obrigatórios:
1. **Pré-gravação / pronto (`draft`):** título opcional da reunião, microfone selecionado (com opção de trocar), opção de transcrição ao vivo vs. processar ao encerrar, botão "Iniciar gravação".
2. **Gravando (`recording`):**
   - Indicador persistente e inequívoco de gravação ativa + cronômetro `mono`.
   - Controles: `Pausar` e `Encerrar`.
   - Indicador discreto de atividade nos dois canais (`Você` / `Sistema`).
   - Feed editorial linear da transcrição ao vivo: timestamp `mono` à esquerda + tag discreta (`Você` para microfone, `Remoto` para sistema) + parágrafo limpo, distinguindo texto parcial de segmentos finais.
   - Auto-scroll inteligente (não puxa a tela se o usuário rolou para cima para ler algo).
3. **Pausada (`paused`):** indicador claro de pausa, cronômetro congelado, controles `Retomar` e `Encerrar`.
4. **Alerta de lacuna (INV-03):** exibido em **dois lugares** — banner discreto no topo da captura **e** marcador inline na linha do tempo da transcrição no ponto exato da lacuna, mostrando horário e duração aproximada (além de sinalização âmbar na pill flutuante).
5. **Finalizando (`finalizing`):** estado após clicar em `Encerrar` enquanto os últimos buffers terminam de ser transcritos e o áudio temporário é descartado.
6. **Erro (`failed`):** informa em qual etapa falhou (captura ou transcrição), garante visualmente que os segmentos anteriores foram salvos e oferece `Tentar novamente` ou `Abrir o que foi salvo`.

### Componente 4 — Pill flutuante (`always-on-top`)
Janela compacta secundária do Tauri exibida automaticamente durante a gravação (e oculta fora dela), para o usuário confirmar que está gravando mesmo com o Pauta minimizado atrás do Meet/Zoom/Teams.

Estados obrigatórios:
1. **Gravando:** ponto vermelho pulsante + cronômetro `mono` + controles `Pausar`, `Encerrar` e `Abrir janela`.
2. **Pausada:** indicador âmbar + cronômetro congelado + controles `Retomar`, `Encerrar` e `Abrir janela`.
3. **Lacuna detectada (INV-03):** sinalização âmbar discreta indicando que houve lacuna na captura (clicar abre a janela principal no ponto da lacuna).

### Tela 5 — Detalhe da reunião (área principal)
Exibida ao selecionar uma reunião encerrada na sidebar (inclusive após reiniciar o app).

Estados obrigatórios:
1. **Cabeçalho:** título editável inline, data/hora, duração total, status e badge/resumo de lacunas (quando houver, listando horários/durações).
2. **Transcrição salva:** feed editorial linear completo com timestamps (`mm:ss`), tags (`Você` / `Remoto`) e marcadores inline de lacunas. Estado vazio amigável se a reunião não teve fala detectada.
3. **Ações:** copiar transcrição inteira para a área de transferência (com feedback visual) e excluir reunião (com confirmação).

*(Anotações manuais, resumo com Codex, decisões/tarefas e chat ficam para os marcos 004–006.)*

---

## 5. Invariantes e critérios de aceite

### Invariantes promovidas neste marco
Ao final da Spec 002, atualizar [`docs/invariantes.md`](../../docs/invariantes.md):
- **INV-01** (`testada`): property test da deduplicação por palavra no código de produto (`packages/transcription` ou crate Rust equivalente).
- **INV-02** (`testada`): property test de monotonicidade e `startMs ≤ endMs` no pipeline de captura e transcrição do produto.
- **INV-03** (`testada`): property test de registro de lacunas + teste de UI confirmando que toda lacuna emitida aparece visível na tela.
- **INV-06** (`testada`): property test da máquina de estados de `Meeting.status` (`packages/shared`), garantindo que nenhuma transição inválida é aceita e `failed` sempre preserva a etapa.
- **INV-12** (`testada` para desktop): teste garantindo que textos de transcrição nunca aparecem nos logs estruturados do app.

### Critérios de aceite (demonstração ponta a ponta)
1. `pnpm verify` verde localmente e no CI (incluindo build/smoke no Windows).
2. No Windows, partindo de estado limpo: aceitar consentimento, escolher microfone, baixar modelo `small` com checksum válido e desconectar a internet.
3. Sem internet: iniciar gravação, falar no microfone e reproduzir áudio do sistema, pausar, retomar e encerrar; ver segmentos finais separados entre `Você` e `Remoto` em tempo real.
4. Provocar uma lacuna ou troca de dispositivo durante a gravação e confirmar que o aviso aparece na tela (INV-03) e fica registrado no detalhe da reunião.
5. Fechar completamente o aplicativo, abrir de novo e confirmar que a reunião, os segmentos e os timestamps continuam intactos no SQLite; confirmar que nenhum arquivo de áudio temporário restou em disco.
6. Executar e documentar as pendências carregadas da Spec 001: teste manual de fone Bluetooth e suspensão/retomada do Windows, além da medição de CPU/latência com uma chamada de vídeo aberta.
