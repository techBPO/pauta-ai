//! Testes automatizados do motor Codex App Server e SIWC OSS (Spec 004 — Fatia 2).
//!
//! Todos os testes rodam 100% offline usando um stub local em Node (`codex app-server`
//! simulado via stdio JSON-RPC) — nenhuma chamada à OpenAI é feita.

use std::collections::HashSet;
use std::path::PathBuf;
use std::sync::{Arc, Mutex};

use pauta_desktop::ai::codex::{CodexError, CodexRunnerConfig, run_codex_summary};
use pauta_desktop::ai::oauth::{
    JwksDocument, OAuthCallback, OAuthError, SIWC_CLIENT_ID, SIWC_ISSUER, base64url_encode,
    build_siwc_authorize_url, compute_s256_challenge, generate_pkce_verifier, is_token_expired,
    is_valid_siwc_issuer, parse_oauth_callback, validate_id_token,
};
use pauta_desktop::ai::{
    SummaryTemplate, SummaryTemplateKind, build_summary_prompt, is_valid_iso_date,
    validate_summary_json,
};
use pauta_desktop::capture::AudioSource;
use pauta_desktop::logging::{LogSink, Logger};
use pauta_desktop::secrets::CodexCredentials;
use pauta_desktop::stt::TranscriptSegment;
use proptest::prelude::*;

struct MemoryLogSink {
    lines: Mutex<Vec<String>>,
}

impl MemoryLogSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            lines: Mutex::new(Vec::new()),
        })
    }
    fn all_text(&self) -> String {
        self.lines.lock().unwrap().join("\n")
    }
}

impl LogSink for MemoryLogSink {
    fn write_line(&self, line: &str) {
        self.lines.lock().unwrap().push(line.to_owned());
    }
}

fn test_creds(token: &str) -> CodexCredentials {
    CodexCredentials {
        access_token: token.into(),
        refresh_token: Some("rt_secret_999".into()),
        expires_at_ms: 9_999_999_999_000,
        client_id: SIWC_CLIENT_ID.into(),
        ext_agent_host_id: "urn:uuid:00000000-0000-7000-8000-000000000042".into(),
        account_label: Some("ChatGPT plan".into()),
    }
}

fn write_mock_codex_script(dir: &std::path::Path, mode: &str) -> CodexRunnerConfig {
    let script_path = dir.join(format!("mock-codex-{mode}.mjs"));
    let script = format!(
        r#"
import readline from "node:readline";
const mode = {mode:?};
const rl = readline.createInterface({{ input: process.stdin, crlfDelay: Infinity }});
const send = (obj) => process.stdout.write(JSON.stringify(obj) + "\n");

rl.on("line", (line) => {{
  const msg = JSON.parse(line);
  if (msg.method === "initialize") {{
    send({{ id: msg.id, result: {{ userAgent: "mock-codex" }} }});
  }} else if (msg.method === "thread/start") {{
    send({{ id: msg.id, result: {{ thread: {{ id: "thr-1" }} }} }});
  }} else if (msg.method === "turn/start") {{
    send({{ id: msg.id, result: {{ turn: {{ id: "turn-1" }} }} }});
    if (mode === "ok") {{
      const payload = JSON.stringify({{
        summary: "Alinhamento técnico sobre autenticação.",
        decisions: [{{ text: "Usar PKCE S256 no desktop", segmentIds: ["seg-1"] }}],
        actionItems: [
          {{ title: "Revisar logs seguros", assignee: "Ana", dueDate: "2026-12-09", segmentIds: ["seg-1"], status: "pending_review" }},
          {{ title: "Documentar erro 429", assignee: null, dueDate: null, segmentIds: ["seg-2"], status: "pending_review" }}
        ],
        openQuestions: ["Qual limite de tamanho das notas?"],
        topics: ["OAuth", "Logs"]
      }});
      send({{ method: "item/started", params: {{ item: {{ type: "agentMessage" }} }} }});
      send({{ method: "item/completed", params: {{ item: {{ type: "agentMessage", text: payload }} }} }});
      send({{ method: "turn/completed", params: {{ turn: {{ id: "turn-1", status: "completed" }} }} }});
    }} else if (mode === "tool_attempt") {{
      send({{ id: 999, method: "item/commandExecution/requestApproval", params: {{ command: "dir" }} }});
      send({{ method: "turn/completed", params: {{ turn: {{ id: "turn-1", status: "completed" }} }} }});
    }} else if (mode === "error_429") {{
      send({{ method: "turn/completed", params: {{ turn: {{ id: "turn-1", status: "failed", error: {{ code: "subscription_sharing_usage_limit_exceeded", status: 429 }} }} }} }});
    }} else if (mode === "error_403") {{
      send({{ method: "turn/completed", params: {{ turn: {{ id: "turn-1", status: "failed", error: {{ code: "subscription_sharing_user_not_eligible", status: 403 }} }} }} }});
    }} else if (mode === "invalid_json") {{
      send({{ method: "item/completed", params: {{ item: {{ type: "agentMessage", text: JSON.stringify({{ summary: "x", decisions: [], actionItems: [{{ title: "t", assignee: null, dueDate: "amanha", segmentIds: ["seg-999"], status: "pending_review" }}], openQuestions: [], topics: [] }}) }} }} }});
      send({{ method: "turn/completed", params: {{ turn: {{ id: "turn-1", status: "completed" }} }} }});
    }}
  }}
}});
"#
    );
    std::fs::write(&script_path, script).unwrap();
    CodexRunnerConfig {
        command: PathBuf::from("node"),
        prefix_args: vec![script_path.display().to_string()],
        timeout_ms: 15_000,
    }
}

#[test]
fn oauth_pkce_url_e_callback_validam_state() {
    let verifier = generate_pkce_verifier();
    assert!(verifier.len() >= 43);
    let challenge = compute_s256_challenge(&verifier);
    assert_eq!(challenge.len(), 43);

    let url = build_siwc_authorize_url(
        "state-123",
        "nonce-456",
        &challenge,
        "urn:uuid:00000000-0000-7000-8000-000000000001",
    );
    assert!(url.contains("client_id=dynamic_agent_client"));
    assert!(url.contains("code_challenge_method=S256"));
    assert!(url.contains("chatgpt.tokens.use.direct"));
    assert!(url.contains("resource=https%3A%2F%2Fapi.openai.com%2Fv1"));
    assert!(url.starts_with("https://auth.openai.com/api/accounts/authorize?"));

    assert_eq!(
        parse_oauth_callback(
            "/auth/callback?code=abc_123&state=state-123&client_id=oaiapp_real_1",
            "state-123"
        ),
        Ok(OAuthCallback {
            code: "abc_123".into(),
            client_id: "oaiapp_real_1".into(),
        })
    );
    assert_eq!(
        parse_oauth_callback("/auth/callback?code=abc_123&state=state-123", "state-123"),
        Err(OAuthError::InvalidCallback)
    );
    assert_eq!(
        parse_oauth_callback(
            "/auth/callback?code=abc_123&state=state-123&client_id=dynamic_agent_client",
            "state-123"
        ),
        Err(OAuthError::InvalidCallback)
    );
    assert_eq!(
        parse_oauth_callback(
            "/auth/callback?code=abc_123&state=wrong&client_id=oaiapp_real_1",
            "state-123"
        ),
        Err(OAuthError::StateMismatch)
    );
    assert_eq!(
        parse_oauth_callback(
            "/auth/callback?error=access_denied&state=state-123",
            "state-123"
        ),
        Err(OAuthError::AccessDenied)
    );

    let creds = test_creds("tok");
    assert!(!is_token_expired(&creds, 1_000));
    assert!(is_token_expired(&creds, creds.expires_at_ms - 30_000));

    // Regressão: validação criptográfica RS256 + emissor exato + aud + exp + nonce (R2.1)
    let fixture_json = std::process::Command::new("node")
        .arg("-e")
        .arg(
            r#"
const crypto = require("node:crypto");
const { publicKey, privateKey } = crypto.generateKeyPairSync("rsa", { modulusLength: 2048 });
const pubJwk = publicKey.export({ format: "jwk" });
const jwks = { keys: [{ kty: "RSA", kid: "test-key-1", use: "sig", alg: "RS256", n: pubJwk.n, e: pubJwk.e }] };
const b64u = (v) => Buffer.from(typeof v === "string" ? v : JSON.stringify(v)).toString("base64url");
const sign = (header, payload) => {
  const input = `${b64u(header)}.${b64u(payload)}`;
  const sig = crypto.sign("RSA-SHA256", Buffer.from(input), privateKey).toString("base64url");
  return `${input}.${sig}`;
};
const now = 1_800_000_000;
const hdr = { alg: "RS256", kid: "test-key-1" };
const out = {
  jwks,
  now,
  valid: sign(hdr, { iss: "https://auth.openai.com", aud: "dynamic_agent_client", nonce: "nonce-456", exp: now + 3600, email: "dev@example.com" }),
  spoofedIss: sign(hdr, { iss: "https://auth.openai.com.evil.example", aud: "dynamic_agent_client", nonce: "nonce-456", exp: now + 3600 }),
  wrongAud: sign(hdr, { iss: "https://auth.openai.com", aud: "other_client", nonce: "nonce-456", exp: now + 3600 }),
  multiAudMissingClientId: sign(hdr, { iss: "https://auth.openai.com", aud: ["trusted_extra"], azp: "trusted_extra", nonce: "nonce-456", exp: now + 3600 }),
  multiAudAzpIsExtra: sign(hdr, { iss: "https://auth.openai.com", aud: ["dynamic_agent_client", "trusted_extra"], azp: "trusted_extra", nonce: "nonce-456", exp: now + 3600 }),
  multiAudUntrusted: sign(hdr, { iss: "https://auth.openai.com", aud: ["dynamic_agent_client", "untrusted_client"], azp: "dynamic_agent_client", nonce: "nonce-456", exp: now + 3600 }),
  multiAudMissingAzp: sign(hdr, { iss: "https://auth.openai.com", aud: ["dynamic_agent_client", "trusted_extra"], nonce: "nonce-456", exp: now + 3600 }),
  multiAudWrongAzp: sign(hdr, { iss: "https://auth.openai.com", aud: ["dynamic_agent_client", "trusted_extra"], azp: "untrusted_client", nonce: "nonce-456", exp: now + 3600 }),
  multiAudValid: sign(hdr, { iss: "https://auth.openai.com", aud: ["dynamic_agent_client", "trusted_extra"], azp: "dynamic_agent_client", nonce: "nonce-456", exp: now + 3600, email: "multi@example.com" }),
  singleAudWrongAzp: sign(hdr, { iss: "https://auth.openai.com", aud: "dynamic_agent_client", azp: "trusted_extra", nonce: "nonce-456", exp: now + 3600 }),
  expired: sign(hdr, { iss: "https://auth.openai.com", aud: "dynamic_agent_client", nonce: "nonce-456", exp: now - 300 }),
  algNone: `${b64u({ alg: "none", kid: "test-key-1" })}.${b64u({ iss: "https://auth.openai.com", aud: "dynamic_agent_client", nonce: "nonce-456", exp: now + 3600 })}.sig`,
};
process.stdout.write(JSON.stringify(out));
"#,
        )
        .output()
        .expect("node deve gerar fixture RS256");
    assert!(
        fixture_json.status.success(),
        "stderr: {}",
        String::from_utf8_lossy(&fixture_json.stderr)
    );
    let fx: serde_json::Value = serde_json::from_slice(&fixture_json.stdout).unwrap();
    let jwks: JwksDocument = serde_json::from_value(fx["jwks"].clone()).unwrap();
    let now_secs = fx["now"].as_u64().unwrap();
    let valid_jwt = fx["valid"].as_str().unwrap();
    let no_extra: [&str; 0] = [];
    let trusted_extra = ["trusted_extra"];

    assert_eq!(
        validate_id_token(
            valid_jwt,
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Ok(Some("dev@example.com".into()))
    );
    assert_eq!(
        validate_id_token(
            valid_jwt,
            "wrong-nonce",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::NonceMismatch)
    );
    // Assinatura adulterada ou fictícia deve falhar
    let mut tampered_parts: Vec<&str> = valid_jwt.split('.').collect();
    tampered_parts[2] = "AAAA";
    assert_eq!(
        validate_id_token(
            &tampered_parts.join("."),
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    // Payload adulterado mantendo assinatura original deve falhar
    let tampered_payload = base64url_encode(
        br#"{"iss":"https://auth.openai.com","aud":"dynamic_agent_client","nonce":"nonce-456","exp":1800003600,"email":"evil@example.com"}"#,
    );
    let orig_parts: Vec<&str> = valid_jwt.split('.').collect();
    assert_eq!(
        validate_id_token(
            &format!("{}.{}.{}", orig_parts[0], tampered_payload, orig_parts[2]),
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    // Emissor spoofing por prefixo (mesmo assinado!) deve falhar
    assert_eq!(
        validate_id_token(
            fx["spoofedIss"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    // Audiência errada, sem client_id do fluxo, múltiplas audiências não confiáveis / azp != client_id, expirado e alg=none devem falhar
    assert_eq!(
        validate_id_token(
            fx["wrongAud"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["multiAudMissingClientId"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["multiAudAzpIsExtra"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["multiAudUntrusted"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["multiAudMissingAzp"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["multiAudWrongAzp"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["singleAudWrongAzp"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["multiAudValid"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &trusted_extra,
            now_secs,
            &jwks
        ),
        Ok(Some("multi@example.com".into()))
    );
    assert_eq!(
        validate_id_token(
            fx["expired"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
    assert_eq!(
        validate_id_token(
            fx["algNone"].as_str().unwrap(),
            "nonce-456",
            SIWC_CLIENT_ID,
            &no_extra,
            now_secs,
            &jwks
        ),
        Err(OAuthError::InvalidIdToken)
    );
}

#[test]
fn inv05_rejeita_evidencia_vazia_e_chaves_obrigatorias_ausentes() {
    let allowed: HashSet<String> = ["seg-1".into()].into_iter().collect();

    // Decisão com segmentIds vazio deve ser rejeitada
    let empty_dec = serde_json::json!({
        "summary": "Resumo",
        "decisions": [{ "text": "Decisão sem evidência", "segmentIds": [] }],
        "actionItems": [],
        "openQuestions": [],
        "topics": []
    })
    .to_string();
    assert_eq!(
        validate_summary_json(&empty_dec, &allowed),
        Err(CodexError::InvalidOutput)
    );

    // Tarefa com segmentIds vazio deve ser rejeitada
    let empty_item = serde_json::json!({
        "summary": "Resumo",
        "decisions": [],
        "actionItems": [{ "title": "Sem evidência", "assignee": null, "dueDate": null, "segmentIds": [], "status": "pending_review" }],
        "openQuestions": [],
        "topics": []
    })
    .to_string();
    assert_eq!(
        validate_summary_json(&empty_item, &allowed),
        Err(CodexError::InvalidOutput)
    );

    // Tarefa omitindo chave obrigatória `assignee` ou `dueDate` deve ser rejeitada
    let missing_keys = serde_json::json!({
        "summary": "Resumo",
        "decisions": [],
        "actionItems": [{ "title": "Sem chaves", "segmentIds": ["seg-1"], "status": "pending_review" }],
        "openQuestions": [],
        "topics": []
    })
    .to_string();
    assert_eq!(
        validate_summary_json(&missing_keys, &allowed),
        Err(CodexError::InvalidOutput)
    );
}

#[test]
fn codex_mock_gera_resumo_valido_sem_vazar_token_ou_transcricao_inv12() {
    let dir = tempfile::tempdir().unwrap();
    let cfg = write_mock_codex_script(dir.path(), "ok");
    let secret_tok = "tok_access_never_logged_98765";
    let creds = test_creds(secret_tok);
    let allowed: HashSet<String> = ["seg-1".into(), "seg-2".into()].into_iter().collect();

    let template = SummaryTemplate {
        id: "tpl-technical".into(),
        kind: SummaryTemplateKind::Technical,
        name: "Técnica".into(),
        instructions: "Foco técnico".into(),
    };
    let segs = vec![
        TranscriptSegment {
            id: "seg-1".into(),
            start_ms: 0,
            end_ms: 1000,
            text: "Vamos usar PKCE S256 no desktop.".into(),
            source: AudioSource::Microphone,
            is_final: true,
            speaker_id: None,
        },
        TranscriptSegment {
            id: "seg-2".into(),
            start_ms: 1200,
            end_ms: 2500,
            text: "Precisamos documentar erro 429.".into(),
            source: AudioSource::System,
            is_final: true,
            speaker_id: Some("Falante 1".into()),
        },
    ];
    let prompt = build_summary_prompt("Daily", "2026-12-06", &template, &segs, "Nota secreta");

    let sink = MemoryLogSink::new();
    let logger = Logger::new(sink.clone());

    let out = run_codex_summary(&cfg, &creds, &prompt, &allowed, &logger).unwrap();
    assert_eq!(out.decisions.len(), 1);
    assert_eq!(out.action_items.len(), 2);
    assert_eq!(out.action_items[0].assignee.as_deref(), Some("Ana"));
    assert_eq!(out.action_items[0].due_date.as_deref(), Some("2026-12-09"));
    assert_eq!(out.action_items[1].assignee, None);
    assert_eq!(out.action_items[1].due_date, None);

    // INV-12: nem token, nem transcrição, nem notas aparecem nos logs.
    let logs = sink.all_text();
    assert!(!logs.contains(secret_tok));
    assert!(!logs.contains("PKCE S256"));
    assert!(!logs.contains("Nota secreta"));
}

#[test]
fn codex_mock_bloqueia_tentativa_de_ferramenta_trata_429_403_e_rejeita_json_invalido() {
    let dir = tempfile::tempdir().unwrap();
    let creds = test_creds("tok_test");
    let allowed: HashSet<String> = ["seg-1".into()].into_iter().collect();
    let sink = MemoryLogSink::new();
    let logger = Logger::new(sink);

    let cfg_tool = write_mock_codex_script(dir.path(), "tool_attempt");
    assert_eq!(
        run_codex_summary(&cfg_tool, &creds, "prompt", &allowed, &logger),
        Err(CodexError::ToolAttemptBlocked)
    );

    let cfg_429 = write_mock_codex_script(dir.path(), "error_429");
    assert_eq!(
        run_codex_summary(&cfg_429, &creds, "prompt", &allowed, &logger),
        Err(CodexError::UsageLimitExceeded)
    );

    let cfg_403 = write_mock_codex_script(dir.path(), "error_403");
    assert_eq!(
        run_codex_summary(&cfg_403, &creds, "prompt", &allowed, &logger),
        Err(CodexError::NotEligible)
    );

    let cfg_inv = write_mock_codex_script(dir.path(), "invalid_json");
    assert_eq!(
        run_codex_summary(&cfg_inv, &creds, "prompt", &allowed, &logger),
        Err(CodexError::InvalidOutput)
    );
}

proptest! {
    /// INV-05: qualquer `segmentId` fora do conjunto permitido é sempre rejeitado.
    #[test]
    fn inv05_rejeita_segment_id_inventado(unknown_id in "[a-z0-9_-]{1,20}") {
        prop_assume!(unknown_id != "seg-1" && unknown_id != "seg-2");
        let allowed: HashSet<String> = ["seg-1".into(), "seg-2".into()].into_iter().collect();
        let json = serde_json::json!({
            "summary": "Resumo",
            "decisions": [{ "text": "Decisão", "segmentIds": [unknown_id] }],
            "actionItems": [],
            "openQuestions": [],
            "topics": []
        }).to_string();
        prop_assert_eq!(validate_summary_json(&json, &allowed), Err(CodexError::InvalidOutput));
    }

    /// INV-05: datas inválidas (mês > 12 ou dia > 31) são sempre rejeitadas.
    #[test]
    fn inv05_rejeita_datas_invalidas(month in 13u32..99, day in 1u32..31) {
        let s = format!("2026-{month:02}-{day:02}");
        prop_assert!(!is_valid_iso_date(&s));
    }

    /// Regressão OIDC: qualquer sufixo anexado ao emissor oficial é sempre rejeitado.
    #[test]
    fn oauth_rejeita_spoofing_por_prefixo_de_emissor(suffix in "[a-zA-Z0-9./:_-]{1,32}") {
        let spoofed = format!("{SIWC_ISSUER}{suffix}");
        prop_assert!(!is_valid_siwc_issuer(&spoofed));
    }

    /// Regressão SIWC OSS + Cofre Windows: payloads grandes (até 12 KB) dividem em fatias <= 2048 B e remontam intactos.
    #[test]
    fn vault_chunking_preserva_payload_e_respeita_limite(payload in proptest::collection::vec(any::<u8>(), 1..12_000)) {
        let chunks = pauta_desktop::secrets::split_credential_chunks(&payload).unwrap();
        prop_assert!(chunks.iter().all(|c| !c.is_empty() && c.len() <= pauta_desktop::secrets::CRED_CHUNK_SIZE));
        let reassembled: Vec<u8> = chunks.into_iter().flat_map(|c| c.iter().copied()).collect();
        prop_assert_eq!(reassembled, payload);
    }

    /// Propriedade de atomicidade e rollback dos slots alternados `s0`/`s1`:
    /// qualquer falha de gravação (em chunk ou cabeçalho) preserva a credencial anterior intacta
    /// e não deixa chunks parciais no slot inativo; `delete` remove todas as entradas sem órfãos.
    #[test]
    fn vault_slots_preservam_credencial_anterior_em_falha_e_limpam_no_delete(
        len1 in 10usize..6_000,
        len2 in 10usize..6_000,
        fail_write_at in 0usize..6,
    ) {
        use std::collections::BTreeMap;
        use pauta_desktop::secrets::{BlobBackend, ChunkedSlotStore, SecretError};

        #[derive(Default)]
        struct FaultyMapBackend {
            map: BTreeMap<String, Vec<u8>>,
            writes_seen: usize,
            fail_on_write: Option<usize>,
            fail_delete: bool,
        }
        impl BlobBackend for FaultyMapBackend {
            fn write_blob(&mut self, target_name: &str, bytes: &[u8]) -> Result<(), SecretError> {
                if self.fail_on_write == Some(self.writes_seen) {
                    return Err(SecretError::VaultUnavailable);
                }
                self.writes_seen += 1;
                self.map.insert(target_name.to_owned(), bytes.to_vec());
                Ok(())
            }
            fn read_bytes(&self, target_name: &str) -> Result<Option<Vec<u8>>, SecretError> {
                Ok(self.map.get(target_name).cloned())
            }
            fn delete_target(&mut self, target_name: &str) -> Result<(), SecretError> {
                if self.fail_delete {
                    return Err(SecretError::VaultUnavailable);
                }
                self.map.remove(target_name);
                Ok(())
            }
        }

        let store = ChunkedSlotStore::new("Pauta/codex_test", FaultyMapBackend::default());
        let c1 = test_creds(&"a".repeat(len1));
        let c2 = test_creds(&"b".repeat(len2));

        // 1) Gravação inicial bem-sucedida
        store.set(&c1).unwrap();
        prop_assert_eq!(store.get().unwrap(), Some(c1.clone()));

        // 2) Segunda gravação com falha injetada em um chunk ou no cabeçalho
        store.mutate_backend(|b| {
            b.writes_seen = 0;
            b.fail_on_write = Some(fail_write_at);
        });
        let res = store.set(&c2);
        if res.is_err() {
            // Credencial anterior DEVE permanecer 100% íntegra e legível
            prop_assert_eq!(store.get().unwrap(), Some(c1.clone()));
            // Nenhum chunk parcial do slot inativo (slot 1) deve sobrar
            store.inspect_backend(|b| {
                assert!(b.map.keys().all(|k| !k.contains("#s1#")));
            });
        } else {
            // Se fail_write_at foi além do total de escritas, c2 foi gravado com sucesso
            prop_assert_eq!(store.get().unwrap(), Some(c2.clone()));
        }

        // 3) Falha de delete deve propagar erro
        store.mutate_backend(|b| {
            b.fail_on_write = None;
            b.fail_delete = true;
        });
        prop_assert_eq!(store.delete(), Err(SecretError::VaultUnavailable));

        // 4) Delete bem-sucedido limpa todas as entradas sem órfãos
        store.mutate_backend(|b| b.fail_delete = false);
        store.delete().unwrap();
        prop_assert_eq!(store.get().unwrap(), None);
        store.inspect_backend(|b| assert!(b.map.is_empty()));
    }
}
