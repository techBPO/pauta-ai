//! Cliente stdio JSON-RPC do `codex app-server` (Spec 004 — R2.2, portado do Spike S4).
//!
//! - Ambiente isolado: `CODEX_HOME` temporário e vazio, variáveis `OPENAI_*`, `CODEX_*`,
//!   `AZURE_OPENAI*` e `ACCESS_TOKEN` herdadas são removidas; apenas `ACCESS_TOKEN` do
//!   OAuth do Pauta é injetado.
//! - Ferramentas desligadas (`--disable` + `sandbox: "read-only"` + `approvalPolicy: "never"`).
//! - Qualquer pedido do servidor (aprovação/ferramenta) é recusado ativamente e aborta o
//!   turno com `CodexError::ToolAttemptBlocked`.
//! - Erros 403 (`subscription_sharing_user_not_eligible`) e 429
//!   (`subscription_sharing_usage_limit_exceeded`) são mapeados em códigos estáveis sem
//!   perder a transcrição.
//! - Nunca registra token, transcrição ou texto do resumo em logs (INV-12).

use std::collections::HashSet;
use std::io::{BufRead, BufReader, Write};
use std::path::PathBuf;
use std::process::{Command, Stdio};
use std::sync::mpsc;
use std::thread;
use std::time::{Duration, Instant};

use serde_json::{Value, json};

use crate::ai::{MeetingSummaryOutput, summary_json_schema, validate_summary_json};
use crate::logging::{LogValue, Logger};
use crate::secrets::CodexCredentials;

/// Ferramentas/recursos do Codex desligados explicitamente na linha de comando (S4).
const DISABLED_FEATURES: &[&str] = &[
    "shell_tool",
    "unified_exec",
    "shell_snapshot",
    "apps",
    "plugins",
    "remote_plugin",
    "image_generation",
    "multi_agent",
    "view_image",
    "browser_use",
    "browser_use_external",
    "computer_use",
    "in_app_browser",
    "skill_search",
    "skill_mcp_dependency_install",
    "tool_suggest",
    "sleep_tool",
    "hooks",
    "goals",
];

const FORBIDDEN_ITEM_TYPES: &[&str] = &[
    "commandExecution",
    "fileChange",
    "mcpToolCall",
    "dynamicToolCall",
    "webSearch",
    "collabAgentToolCall",
    "imageGeneration",
];

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum CodexError {
    #[error("conecte sua conta ChatGPT nos Ajustes antes de gerar o resumo")]
    NotConnected,
    #[error("sua conta ChatGPT não está elegível para o uso via Codex App Server (403)")]
    NotEligible,
    #[error("limite de uso do plano ChatGPT atingido (429); tente novamente mais tarde")]
    UsageLimitExceeded,
    #[error("sessão do ChatGPT expirada ou recusada (401); reconecte nos Ajustes")]
    Unauthorized,
    #[error("executável codex não encontrado no sistema")]
    BinaryNotFound,
    #[error("tentativa de chamada de ferramenta bloqueada pelo Pauta")]
    ToolAttemptBlocked,
    #[error("a saída do Codex não passou na validação de schema ou fidelidade (INV-05)")]
    InvalidOutput,
    #[error("tempo limite esgotado aguardando o resumo do Codex")]
    Timeout,
    #[error("o processo codex app-server falhou")]
    ProcessFailed,
    #[error("o turno foi cancelado após mudança de sessão")]
    Cancelled,
}

impl CodexError {
    pub fn code(&self) -> &'static str {
        match self {
            CodexError::NotConnected => "codex_not_connected",
            CodexError::NotEligible => "subscription_sharing_user_not_eligible",
            CodexError::UsageLimitExceeded => "subscription_sharing_usage_limit_exceeded",
            CodexError::Unauthorized => "codex_unauthorized",
            CodexError::BinaryNotFound => "codex_binary_not_found",
            CodexError::ToolAttemptBlocked => "codex_tool_attempt_blocked",
            CodexError::InvalidOutput => "codex_invalid_output",
            CodexError::Timeout => "codex_timeout",
            CodexError::ProcessFailed => "codex_process_failed",
            CodexError::Cancelled => "codex_cancelled",
        }
    }
}

#[derive(Clone, Debug)]
pub struct CodexRunnerConfig {
    pub command: PathBuf,
    pub prefix_args: Vec<String>,
    pub timeout_ms: u64,
}

impl Default for CodexRunnerConfig {
    fn default() -> Self {
        Self {
            command: PathBuf::from("codex"),
            prefix_args: Vec::new(),
            timeout_ms: 180_000,
        }
    }
}

fn classify_error_text(raw: &str) -> CodexError {
    let lower = raw.to_ascii_lowercase();
    if lower.contains("subscription_sharing_user_not_eligible") || lower.contains("403") {
        return CodexError::NotEligible;
    }
    if lower.contains("subscription_sharing_usage_limit_exceeded") || lower.contains("429") {
        return CodexError::UsageLimitExceeded;
    }
    if lower.contains("401") || lower.contains("unauthorized") || lower.contains("invalid_token") {
        return CodexError::Unauthorized;
    }
    CodexError::ProcessFailed
}

struct TempDirGuard(PathBuf);

impl Drop for TempDirGuard {
    fn drop(&mut self) {
        let _ = std::fs::remove_dir_all(&self.0);
    }
}

fn build_codex_args(prefix: &[String]) -> Vec<String> {
    let mut args = prefix.to_vec();
    args.extend(
        [
            "app-server",
            "--listen",
            "stdio://",
            "-c",
            r#"model_provider="openai_chatgpt_plan""#,
            "-c",
            r#"model_providers.openai_chatgpt_plan.name="ChatGPT plan""#,
            "-c",
            r#"model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1""#,
            "-c",
            r#"model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN""#,
            "-c",
            r#"model_providers.openai_chatgpt_plan.wire_api="responses""#,
            "-c",
            "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
            "-c",
            "model_providers.openai_chatgpt_plan.supports_websockets=false",
            "-c",
            r#"web_search="disabled""#,
        ]
        .into_iter()
        .map(str::to_owned),
    );
    for feat in DISABLED_FEATURES {
        args.push("--disable".into());
        args.push((*feat).into());
    }
    args
}

/// Executa um turno isolado no `codex app-server` e valida o JSON retornado (INV-05).
pub fn run_codex_summary(
    cfg: &CodexRunnerConfig,
    creds: &CodexCredentials,
    prompt: &str,
    allowed_segment_ids: &HashSet<String>,
    logger: &Logger,
) -> Result<MeetingSummaryOutput, CodexError> {
    let result = run_codex_turn(cfg, creds, prompt, &summary_json_schema())
        .and_then(|raw| validate_summary_json(&raw, allowed_segment_ids));

    match &result {
        Ok(out) => logger.info(
            "codex.summary_completed",
            &[
                ("decisions", LogValue::from(out.decisions.len())),
                ("action_items", LogValue::from(out.action_items.len())),
            ],
        ),
        Err(e) => logger.warn(
            "codex.summary_failed",
            &[("code", LogValue::Code(e.code()))],
        ),
    }

    result
}

/// Transporte comum: um turno numa thread efêmera, `read-only`, sem ferramentas e com
/// `outputSchema` estrito. Devolve o texto bruto da última mensagem do agente; quem chama
/// valida o JSON. Não registra logs (cada fluxo registra só seus próprios códigos).
pub fn run_codex_turn(
    cfg: &CodexRunnerConfig,
    creds: &CodexCredentials,
    prompt: &str,
    output_schema: &Value,
) -> Result<String, CodexError> {
    run_codex_turn_while(cfg, creds, prompt, output_schema, || true)
}

/// Cancela pelo caminho de encerramento do processo quando o escopo do turno muda.
pub fn run_codex_turn_while(
    cfg: &CodexRunnerConfig,
    creds: &CodexCredentials,
    prompt: &str,
    output_schema: &Value,
    is_current: impl Fn() -> bool,
) -> Result<String, CodexError> {
    let check_scope = || {
        if is_current() {
            Ok(())
        } else {
            Err(CodexError::Cancelled)
        }
    };
    check_scope()?;
    let base = std::env::temp_dir().join(format!("pauta-codex-{}", uuid::Uuid::now_v7()));
    let codex_home = base.join("codex-home");
    let cwd = base.join("cwd");
    std::fs::create_dir_all(&codex_home).map_err(|_| CodexError::ProcessFailed)?;
    std::fs::create_dir_all(&cwd).map_err(|_| CodexError::ProcessFailed)?;
    let _guard = TempDirGuard(base);

    let mut cmd = Command::new(&cfg.command);
    cmd.args(build_codex_args(&cfg.prefix_args))
        .current_dir(&cwd)
        .stdin(Stdio::piped())
        .stdout(Stdio::piped())
        .stderr(Stdio::null());

    // Remove variáveis sensíveis herdadas (nunca reutiliza credenciais de outros apps).
    cmd.env_clear();
    for (k, v) in std::env::vars_os() {
        let key = k.to_string_lossy();
        let upper = key.to_ascii_uppercase();
        if upper.starts_with("OPENAI_")
            || upper.starts_with("CODEX_")
            || upper.starts_with("AZURE_OPENAI")
            || upper == "ACCESS_TOKEN"
        {
            continue;
        }
        cmd.env(k, v);
    }
    cmd.env("CODEX_HOME", &codex_home);
    cmd.env("ACCESS_TOKEN", &creds.access_token);

    check_scope()?;
    let mut child = cmd.spawn().map_err(|e| {
        if e.kind() == std::io::ErrorKind::NotFound {
            CodexError::BinaryNotFound
        } else {
            CodexError::ProcessFailed
        }
    })?;

    let mut stdin = child.stdin.take().ok_or(CodexError::ProcessFailed)?;
    let stdout = child.stdout.take().ok_or(CodexError::ProcessFailed)?;

    let (line_tx, line_rx) = mpsc::channel::<String>();
    let reader_handle = thread::spawn(move || {
        let reader = BufReader::new(stdout);
        for line in reader.lines().map_while(Result::ok) {
            if line_tx.send(line).is_err() {
                break;
            }
        }
    });

    let deadline = Instant::now() + Duration::from_millis(cfg.timeout_ms.max(1_000));
    let mut next_id: u64 = 1;

    let send_json = |stdin: &mut std::process::ChildStdin, val: &Value| -> Result<(), CodexError> {
        let mut s = serde_json::to_string(val).map_err(|_| CodexError::ProcessFailed)?;
        s.push('\n');
        stdin
            .write_all(s.as_bytes())
            .and_then(|_| stdin.flush())
            .map_err(|_| CodexError::ProcessFailed)
    };

    let mut final_message: Option<String> = None;
    let mut turn_id: Option<String> = None;
    let mut tool_blocked = false;
    let mut turn_completed = false;
    let mut turn_error: Option<CodexError> = None;

    let wait_response = |expected_id: u64,
                         stdin: &mut std::process::ChildStdin,
                         final_message: &mut Option<String>,
                         turn_id: &Option<String>,
                         tool_blocked: &mut bool,
                         turn_completed: &mut bool,
                         turn_error: &mut Option<CodexError>|
     -> Result<Value, CodexError> {
        loop {
            check_scope()?;
            let now = Instant::now();
            if now >= deadline {
                return Err(CodexError::Timeout);
            }
            let wait = (deadline - now).min(Duration::from_millis(100));
            match line_rx.recv_timeout(wait) {
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => return Err(CodexError::ProcessFailed),
                Ok(line) => {
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    // Pedido do servidor (tem `id` e `method`): recusa sempre!
                    if let (Some(req_id), Some(method)) =
                        (msg.get("id"), msg.get("method").and_then(Value::as_str))
                    {
                        *tool_blocked = true;
                        let reply = if method == "item/commandExecution/requestApproval"
                            || method == "item/fileChange/requestApproval"
                        {
                            json!({ "id": req_id, "result": { "decision": "decline" } })
                        } else if method == "applyPatchApproval" || method == "execCommandApproval"
                        {
                            json!({ "id": req_id, "result": { "decision": { "denied": { "rejection": "recusado pelo Pauta" } } } })
                        } else {
                            json!({ "id": req_id, "error": { "code": -32601, "message": "recusado pelo Pauta" } })
                        };
                        let _ = send_json(stdin, &reply);
                        continue;
                    }
                    // Resposta a um pedido nosso
                    if msg.get("id").and_then(Value::as_u64) == Some(expected_id) {
                        if let Some(err) = msg.get("error") {
                            return Err(classify_error_text(&err.to_string()));
                        }
                        return Ok(msg.get("result").cloned().unwrap_or(Value::Null));
                    }
                    // Notificação do servidor
                    if let Some(method) = msg.get("method").and_then(Value::as_str) {
                        handle_notification(
                            method,
                            msg.get("params"),
                            final_message,
                            turn_id,
                            tool_blocked,
                            turn_completed,
                            turn_error,
                        );
                    }
                }
            }
        }
    };

    let result: Result<String, CodexError> = (|| {
        // 1. initialize
        let init_id = next_id;
        next_id += 1;
        send_json(
            &mut stdin,
            &json!({
                "id": init_id,
                "method": "initialize",
                "params": {
                    "clientInfo": { "name": "pauta", "title": "Pauta", "version": "0.1.0" },
                    "capabilities": null
                }
            }),
        )?;
        let _ = wait_response(
            init_id,
            &mut stdin,
            &mut final_message,
            &turn_id,
            &mut tool_blocked,
            &mut turn_completed,
            &mut turn_error,
        )?;

        // 2. initialized
        send_json(&mut stdin, &json!({ "method": "initialized" }))?;

        // 3. thread/start (sandbox read-only, approvalPolicy never, ephemeral)
        let thread_req_id = next_id;
        next_id += 1;
        send_json(
            &mut stdin,
            &json!({
                "id": thread_req_id,
                "method": "thread/start",
                "params": {
                    "cwd": cwd.display().to_string(),
                    "sandbox": "read-only",
                    "approvalPolicy": "never",
                    "ephemeral": true
                }
            }),
        )?;
        let thread_res = wait_response(
            thread_req_id,
            &mut stdin,
            &mut final_message,
            &turn_id,
            &mut tool_blocked,
            &mut turn_completed,
            &mut turn_error,
        )?;
        let thread_id = thread_res
            .pointer("/thread/id")
            .and_then(Value::as_str)
            .ok_or(CodexError::ProcessFailed)?
            .to_owned();

        // 4. turn/start com outputSchema estrito
        check_scope()?;
        let turn_req_id = next_id;
        send_json(
            &mut stdin,
            &json!({
                "id": turn_req_id,
                "method": "turn/start",
                "params": {
                    "threadId": thread_id,
                    "input": [{ "type": "text", "text": prompt, "text_elements": [] }],
                    "outputSchema": output_schema
                }
            }),
        )?;
        let turn_res = wait_response(
            turn_req_id,
            &mut stdin,
            &mut final_message,
            &turn_id,
            &mut tool_blocked,
            &mut turn_completed,
            &mut turn_error,
        )?;
        turn_id = turn_res
            .pointer("/turn/id")
            .and_then(Value::as_str)
            .map(str::to_owned);

        // 5. Aguarda turn/completed
        while !turn_completed {
            check_scope()?;
            let now = Instant::now();
            if now >= deadline {
                return Err(CodexError::Timeout);
            }
            let wait = (deadline - now).min(Duration::from_millis(100));
            match line_rx.recv_timeout(wait) {
                Err(mpsc::RecvTimeoutError::Timeout) => continue,
                Err(mpsc::RecvTimeoutError::Disconnected) => break,
                Ok(line) => {
                    let Ok(msg) = serde_json::from_str::<Value>(&line) else {
                        continue;
                    };
                    if let (Some(req_id), Some(method)) =
                        (msg.get("id"), msg.get("method").and_then(Value::as_str))
                    {
                        tool_blocked = true;
                        let reply = if method == "item/commandExecution/requestApproval"
                            || method == "item/fileChange/requestApproval"
                        {
                            json!({ "id": req_id, "result": { "decision": "decline" } })
                        } else {
                            json!({ "id": req_id, "error": { "code": -32601, "message": "recusado pelo Pauta" } })
                        };
                        let _ = send_json(&mut stdin, &reply);
                        continue;
                    }
                    if let Some(method) = msg.get("method").and_then(Value::as_str) {
                        handle_notification(
                            method,
                            msg.get("params"),
                            &mut final_message,
                            &turn_id,
                            &mut tool_blocked,
                            &mut turn_completed,
                            &mut turn_error,
                        );
                    }
                }
            }
        }

        check_scope()?;
        if tool_blocked {
            return Err(CodexError::ToolAttemptBlocked);
        }
        if let Some(err) = turn_error {
            return Err(err);
        }
        final_message.ok_or(CodexError::InvalidOutput)
    })();

    drop(stdin);
    let _ = child.kill();
    let _ = child.wait();
    let _ = reader_handle.join();

    result
}

fn handle_notification(
    method: &str,
    params: Option<&Value>,
    final_message: &mut Option<String>,
    turn_id: &Option<String>,
    tool_blocked: &mut bool,
    turn_completed: &mut bool,
    turn_error: &mut Option<CodexError>,
) {
    let Some(params) = params else { return };
    if method == "item/started" || method == "item/completed" {
        if let Some(item_type) = params.pointer("/item/type").and_then(Value::as_str) {
            if FORBIDDEN_ITEM_TYPES.contains(&item_type) {
                *tool_blocked = true;
            }
            if method == "item/completed"
                && item_type == "agentMessage"
                && let Some(txt) = params.pointer("/item/text").and_then(Value::as_str)
            {
                *final_message = Some(txt.to_owned());
            }
        }
    } else if method == "turn/completed" {
        let matches_turn = match turn_id {
            Some(id) => params.pointer("/turn/id").and_then(Value::as_str) == Some(id.as_str()),
            None => true,
        };
        if matches_turn {
            *turn_completed = true;
            let status = params
                .pointer("/turn/status")
                .and_then(Value::as_str)
                .unwrap_or("");
            if status != "completed" {
                let err_text = params
                    .pointer("/turn/error")
                    .map(Value::to_string)
                    .unwrap_or_default();
                *turn_error = Some(classify_error_text(&err_text));
            }
        }
    }
}
