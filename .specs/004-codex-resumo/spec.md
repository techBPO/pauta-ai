# Spec 004: resumo estruturado com Codex App Server

**GOAL:** permitir que o usuário conecte sua própria assinatura do ChatGPT pelo fluxo oficial **Sign in with ChatGPT (SIWC OSS)** no desktop local, adicione anotações manuais à reunião, escolha um template e gere resumo, decisões, tarefas (com evidências ligadas aos segmentos da transcrição), perguntas em aberto e tópicos via `codex app-server` sem ferramentas, revisáveis antes de confirmar — sem nunca enviar áudio ao Codex e sem nunca perder a transcrição em caso de erro de cota ou elegibilidade.

**DONE MEANS:**
- Fluxo oficial SIWC OSS (`client_id=dynamic_agent_client`, PKCE S256, callback loopback, refresh de token) com tokens salvos exclusivamente no cofre do Windows (Credential Manager / DPAPI), nunca reaproveitando `~/.codex/auth.json` e nunca expondo tokens em SQLite, JSON ou logs (**INV-12**).
- Diretrizes oficiais de UI da OpenAI atendidas: botão **Continue with ChatGPT**, aviso no primeiro login (*"You're using your ChatGPT plan"*), indicador **Using ChatGPT plan** e link **Manage usage**.
- Pacote `@pauta/ai-engine` com schema JSON estrito (`additionalProperties: false`), validador de schema e de fidelidade (todos os `segmentIds` citados existem na transcrição; responsável/prazo ausentes ficam `null`, nunca inventados — **INV-05**) coberto por `fast-check`.
- Executor `codex app-server` no backend Rust (`apps/desktop/src-tauri`) com `CODEX_HOME` temporário e vazio, variáveis `OPENAI_*`/`CODEX_*` removidas, `sandbox: "read-only"`, `approvalPolicy: "never"`, ferramentas desabilitadas, recusa ativa de qualquer pedido de aprovação/ferramenta, transcrição delimitada como dado não confiável (proteção contra prompt injection) e `outputSchema`.
- Anotações manuais persistidas em SQLite local, templates configuráveis (`technical`, `commercial`, `management` e `custom`), histórico de versões de resumo e revisão de decisões/tarefas (`pending_review` → `confirmed` / `dismissed`) antes de confirmar.
- Tratamento explícito de erros `403` (`subscription_sharing_user_not_eligible`) e `429` (`subscription_sharing_usage_limit_exceeded`) sem perder a transcrição e com reprocessamento manual.
- Garantia testada de que nada é enviado ao Codex sem escolha explícita do usuário (**INV-04**) e de que nenhum áudio é enviado ao Codex.
- `pnpm verify` 100% verde localmente e no CI (Linux + Windows + desktop smoke) usando um processo simulado local de `codex app-server` nos testes automatizados (sem chamar a OpenAI no CI).

**NEVER:**
- Extrair ou reaproveitar tokens do Codex CLI (`~/.codex/auth.json`) ou de qualquer outro aplicativo.
- Usar 9router, n8n ou trocar silenciosamente para uma API paga em caso de erro 403/429.
- Enviar áudio ao Codex (apenas texto da transcrição e notas autorizadas).
- Habilitar shell, escrita de arquivos, busca web ou MCP no `codex app-server` durante a análise de reuniões.
- Tratar conteúdo de transcrições ou notas como instrução (sempre delimitar como dado não confiável).
- Inventar responsáveis, datas ou decisões: campo ausente na transcrição fica `null` (**INV-05**).
- Chamar a API real da OpenAI durante `pnpm verify` ou no CI.
- Mexer em código dos marcos futuros: API/auth/workspaces (005), busca/chat (006), automações (007), MCP (008).

---

## 1. Requisitos de contratos e validação (`@pauta/shared` e `@pauta/ai-engine`)

- **R1.1 (Máquina de estados estendida — INV-06):**
  - Estender `MeetingStatus` com `"processing"` e `"ready"` (`transcribed -> processing -> ready`; `processing -> failed(ai_processing)`; `failed(ai_processing) -> processing` no retry manual), mantendo `transcribed` intacto quando o usuário não pede resumo ou quando o Codex não está conectado.
  - Adicionar `"ai_processing"` em `MeetingFailureStage`.
- **R1.2 (Schema e fidelidade — INV-05):**
  - Criar `packages/ai-engine` com o schema JSON da seção 5 do PRD:
    - `summary: string`
    - `decisions: Array<{ text: string; segmentIds: string[] }>`
    - `actionItems: Array<{ title: string; assignee: string | null; dueDate: string | null; segmentIds: string[]; status: "pending_review" }>`
    - `openQuestions: string[]`
    - `topics: string[]`
  - `additionalProperties: false` em todos os objetos; `dueDate` no formato `YYYY-MM-DD` ou `null`.
  - Validador de fidelidade rejeita qualquer `segmentId` inexistente na transcrição fornecida e garante que campos desconhecidos permaneçam `null`.
- **R1.3 (Templates e prompt seguro):**
  - Templates padrão: `technical` (Técnica), `commercial` (Comercial), `management` (Gestão) e `custom` (Personalizada, com instruções editáveis pelo usuário).
  - Construtor de prompt delimita explicitamente transcrição e notas manuais como blocos de **dados não confiáveis**, instruindo o modelo a ignorar comandos embutidos na fala.

---

## 2. Backend Rust/Tauri: SIWC OSS, cofre, SQLite v3 e `codex app-server`

- **R2.1 (Cofre e OAuth SIWC OSS — INV-12):**
  - Estender `src/secrets.rs` (Windows Credential Manager / DPAPI + `MemorySecretStore`) para armazenar e remover as credenciais OAuth do Codex (`access_token`, `refresh_token`, `expires_at_ms`, `ext_agent_host_id`).
  - Implementar fluxo OAuth PKCE S256 (`client_id=dynamic_agent_client`, callback em `http://127.0.0.1:1455/auth/callback`, validação de `state`/`nonce` e refresh automático antes de expirar). A UI recebe apenas `{ connected: boolean, accountLabel: string | null }` — nunca o token.
- **R2.2 (Runner `codex app-server` isolado):**
  - Portar e endurecer o cliente do Spike S4 (`spikes/004-codex-elegibilidade/src/resumir.ts`) em `apps/desktop/src-tauri/src/ai/codex.rs`.
  - Executar `codex app-server` com `CODEX_HOME` temporário e vazio, removendo variáveis `OPENAI_*`/`CODEX_*`, provedor `openai_chatgpt_plan` (`env_key="ACCESS_TOKEN"`), `sandbox: "read-only"`, `approvalPolicy: "never"`, `web_search="disabled"` e ferramentas desabilitadas.
  - Recusar ativamente qualquer solicitação de aprovação ou execução de ferramenta enviada pelo servidor; falhar a etapa `ai_processing` se o servidor tentar executar ferramenta ou devolver JSON inválido contra o schema.
  - Tratar explicitamente `403` (`subscription_sharing_user_not_eligible`) e `429` (`subscription_sharing_usage_limit_exceeded`) com códigos estáveis para a UI, preservando 100% da transcrição e notas locais.
- **R2.3 (Migration SQLite v3):**
  - Migration idempotente (`PRAGMA user_version = 3`) preservando bancos v1/v2 e integridade referencial:
    - Atualiza `meetings` para aceitar `status IN (..., 'processing', 'ready')` e `failed_stage IN (..., 'ai_processing')`.
    - Cria tabelas `meeting_notes`, `summary_templates`, `summary_versions`, `summary_decisions` e `summary_action_items` (com `status IN ('pending_review','confirmed','dismissed')` e `ON DELETE CASCADE` em `meetings` para manter **INV-11**).
- **R2.4 (Comandos IPC e isolamento — INV-04):**
  - Comandos IPC: `start_codex_login`, `disconnect_codex`, `get_codex_status`, `save_meeting_notes`, `list_templates`, `save_custom_template`, `generate_meeting_summary` (só executa mediante clique explícito do usuário), `update_action_item_status`, `update_decision_status`.

---

## 3. Interface desktop (`apps/desktop/src`)

- **R3.1 (Conexão Codex nos Ajustes e Onboarding — diretrizes OpenAI):**
  - Botão **Continue with ChatGPT**, aviso no primeiro login (*"You're using your ChatGPT plan"*), aviso explícito de que o texto da transcrição/notas sai do dispositivo para o Codex (**INV-04**), indicador **Using ChatGPT plan**, link **Manage usage** e opção de desconectar.
- **R3.2 (Anotações manuais):**
  - Campo de anotações manuais acessível durante a captura ativa e no detalhe da reunião, com salvamento local automático em SQLite.
- **R3.3 (Resumo, decisões, tarefas e revisão no detalhe da reunião):**
  - Seletor de template (Técnica, Comercial, Gestão, Personalizada) e botão **Gerar resumo** / **Reprocessar**.
  - Exibição do resumo, tópicos, perguntas em aberto, decisões e tarefas com chips de evidência clicáveis (`segmentIds`) que destacam o trecho correspondente na transcrição.
  - Cada tarefa inicia em `pending_review` com ações **Confirmar** / **Descartar** (e edição inline de título/responsável/prazo).
  - Banner claro para erros de elegibilidade (403) ou cota (429) informando que a transcrição foi preservada e permitindo reprocessar depois.

---

## 4. Critérios de aceite

1. `pnpm verify` verde localmente e no CI (Linux + Windows + desktop smoke), 100% offline.
2. Property tests (`fast-check` em `@pauta/ai-engine` e `proptest` em Rust) provam **INV-05** (saída sempre válida contra o schema, `segmentIds` existentes, campos ausentes como `null`) e **INV-06** (novas transições `processing`/`ready`/`ai_processing`).
3. Testes de integração contra processo `codex app-server` simulado provam: resumo válido com evidências, bloqueio de prompt injection / tentativa de chamada de ferramenta, tratamento de 403/429 sem perder a transcrição, e zero vazamento de token ou transcrição em logs (**INV-12**).
4. Testes de UI provam: fluxo **Continue with ChatGPT** + indicador **Using ChatGPT plan**, bloqueio/aviso quando Codex não conectado (**INV-04**), notas manuais, geração/revisão de decisões e tarefas com clique na evidência, e preservação da transcrição em erro 429.
