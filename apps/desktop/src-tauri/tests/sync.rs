//! Testes do cliente HTTP de sincronização, fila FIFO SQLite v4 e isolamento (Spec 005 — R4.1, R4.2).
//!
//! Todos os testes usam um servidor HTTP loopback descartável (`TcpListener` em `127.0.0.1:0`)
//! e `MemorySecretStore`, rodando em Linux e Windows no `cargo test`.

use std::collections::HashSet;
use std::io::{Read, Write};
use std::net::TcpListener;
use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::thread;

use pauta_desktop::capture::AudioSource;
use pauta_desktop::logging::{LogSink, Logger};
use pauta_desktop::secrets::{MemorySecretStore, PautaSessionCredentials, SecretStore};
use pauta_desktop::state::{MeetingEvent, MeetingStatus, TranscriptionMode};
use pauta_desktop::storage::{
    MeetingVisibility, RemoteMeetingSnapshot, Storage, StorageError, SyncOperation, iso8601_utc,
    now_ms, parse_iso8601_utc_ms,
};
use pauta_desktop::stt::{SttProvider, TranscriptSegment};
use pauta_desktop::sync::{
    MAX_GAPS_PER_BATCH, MAX_SEGMENTS_BATCH_BYTES, MAX_SEGMENTS_PER_BATCH, SyncClient, SyncError,
    split_segments_and_gaps_into_batches, validate_api_base_url,
};
use proptest::prelude::*;
use serde_json::{Value, json};

#[derive(Default)]
struct MemoryLogSink {
    lines: Mutex<Vec<String>>,
}

impl LogSink for MemoryLogSink {
    fn write_line(&self, line: &str) {
        self.lines.lock().unwrap().push(line.to_owned());
    }
}

#[derive(Clone, Debug)]
struct CapturedRequest {
    method: String,
    path: String,
    auth: Option<String>,
    body: String,
}

struct MockServer {
    base_url: String,
    requests: Arc<Mutex<Vec<CapturedRequest>>>,
    stop: Arc<std::sync::atomic::AtomicBool>,
    handle: Option<thread::JoinHandle<()>>,
}

impl MockServer {
    fn start<F>(handler: F) -> Self
    where
        F: Fn(&CapturedRequest) -> (u16, String) + Send + Sync + 'static,
    {
        let listener = TcpListener::bind("127.0.0.1:0").expect("bind mock server");
        let addr = listener.local_addr().expect("local_addr");
        listener.set_nonblocking(true).expect("nonblocking");
        let requests = Arc::new(Mutex::new(Vec::new()));
        let stop = Arc::new(std::sync::atomic::AtomicBool::new(false));
        let reqs_clone = requests.clone();
        let stop_clone = stop.clone();
        let handler = Arc::new(handler);

        let handle = thread::spawn(move || {
            while !stop_clone.load(Ordering::SeqCst) {
                match listener.accept() {
                    Ok((mut stream, _)) => {
                        let _ = stream.set_nonblocking(false);
                        let _ = stream.set_read_timeout(Some(std::time::Duration::from_secs(2)));
                        let req = read_http_request(&mut stream);
                        reqs_clone.lock().unwrap().push(req.clone());
                        let (status, body) = handler(&req);
                        let reason = match status {
                            200 => "OK",
                            201 => "Created",
                            204 => "No Content",
                            400 => "Bad Request",
                            401 => "Unauthorized",
                            403 => "Forbidden",
                            404 => "Not Found",
                            409 => "Conflict",
                            410 => "Gone",
                            _ => "Error",
                        };
                        let resp = format!(
                            "HTTP/1.1 {status} {reason}\r\nContent-Type: application/json\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                            body.len(),
                            body
                        );
                        let _ = stream.write_all(resp.as_bytes());
                        let _ = stream.flush();
                    }
                    Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                        thread::sleep(std::time::Duration::from_millis(5));
                    }
                    Err(_) => break,
                }
            }
        });

        Self {
            base_url: format!("http://127.0.0.1:{}", addr.port()),
            requests,
            stop,
            handle: Some(handle),
        }
    }

    fn requests(&self) -> Vec<CapturedRequest> {
        self.requests.lock().unwrap().clone()
    }
}

impl Drop for MockServer {
    fn drop(&mut self) {
        self.stop.store(true, Ordering::SeqCst);
        if let Some(h) = self.handle.take() {
            let _ = h.join();
        }
    }
}

fn read_http_request(stream: &mut std::net::TcpStream) -> CapturedRequest {
    let mut buf = Vec::new();
    let mut tmp = [0u8; 4096];
    let mut header_end = None;
    let mut content_length = 0usize;

    loop {
        match stream.read(&mut tmp) {
            Ok(0) => break,
            Ok(n) => {
                buf.extend_from_slice(&tmp[..n]);
                if header_end.is_none()
                    && let Some(pos) = buf.windows(4).position(|w| w == b"\r\n\r\n")
                {
                    header_end = Some(pos + 4);
                    let headers_str = String::from_utf8_lossy(&buf[..pos]);
                    for line in headers_str.lines() {
                        if let Some((k, v)) = line.split_once(':')
                            && k.eq_ignore_ascii_case("content-length")
                        {
                            content_length = v.trim().parse().unwrap_or(0);
                        }
                    }
                }
                if let Some(end) = header_end
                    && buf.len() >= end + content_length
                {
                    break;
                }
            }
            Err(_) => break,
        }
    }

    let end = header_end.unwrap_or(buf.len());
    let head = String::from_utf8_lossy(&buf[..end]).into_owned();
    let mut lines = head.lines();
    let req_line = lines.next().unwrap_or("");
    let mut parts = req_line.split_whitespace();
    let method = parts.next().unwrap_or("").to_owned();
    let path = parts.next().unwrap_or("").to_owned();
    let mut auth = None;
    for line in lines {
        if let Some((k, v)) = line.split_once(':')
            && k.eq_ignore_ascii_case("authorization")
        {
            auth = Some(v.trim().to_owned());
        }
    }
    let body = if end < buf.len() {
        String::from_utf8_lossy(&buf[end..]).into_owned()
    } else {
        String::new()
    };
    CapturedRequest {
        method,
        path,
        auth,
        body,
    }
}

fn sample_creds(base_url: &str, access: &str, refresh: &str, expires_at_ms: u64) -> PautaSessionCredentials {
    PautaSessionCredentials {
        api_base_url: base_url.to_owned(),
        access_token: access.to_owned(),
        refresh_token: refresh.to_owned(),
        expires_at_ms,
        user_id: "00000000-0000-7000-8000-000000000001".into(),
        user_email: "alice@example.com".into(),
        user_name: "Alice".into(),
    }
}

#[test]
fn validate_api_base_url_bloqueia_http_nao_loopback_e_userinfo() {
    assert_eq!(
        validate_api_base_url("https://api.pauta.local/").unwrap(),
        "https://api.pauta.local"
    );
    assert_eq!(
        validate_api_base_url("http://127.0.0.1:3001/").unwrap(),
        "http://127.0.0.1:3001"
    );
    assert_eq!(
        validate_api_base_url("http://localhost:3001").unwrap(),
        "http://localhost:3001"
    );
    assert!(validate_api_base_url("http://example.com").is_err());
    assert!(validate_api_base_url("http://localhost:80@evil.com").is_err());
    assert!(validate_api_base_url("https://user@api.example.com").is_err());
    assert!(validate_api_base_url("http://127.0.0.1:3001\r\nX-Inject: 1").is_err());
}

#[test]
fn iso8601_parse_roundtrip() {
    for ms in [0u64, 1_700_000_000_123, 1_796_594_212_252, 2_000_000_000_999] {
        let s = iso8601_utc(ms);
        assert_eq!(parse_iso8601_utc_ms(&s), Some(ms));
    }
}

#[test]
fn inv04_desconectado_faz_zero_chamadas_de_rede() {
    let server = MockServer::start(|_| (200, "{}".into()));
    let secrets = Arc::new(MemorySecretStore::new());
    let sink = Arc::new(MemoryLogSink::default());
    let client = SyncClient::new(secrets.clone(), Logger::new(sink));
    let storage = Mutex::new(Storage::open_in_memory().unwrap());
    {
        let mut s = storage.lock().unwrap();
        let m = s
            .create_meeting("Reunião Offline", TranscriptionMode::Live)
            .unwrap();
        s.apply_event(&m.id, MeetingEvent::Start).unwrap();
        s.apply_event(&m.id, MeetingEvent::Finish).unwrap();
        s.apply_event(&m.id, MeetingEvent::CompleteTranscription)
            .unwrap();
    }

    // Sem sessão e sem workspace: zero chamadas HTTP!
    let report = client.sync_now(&storage, None).unwrap();
    assert!(!report.connected);
    assert!(server.requests().is_empty());

    // Mesmo com workspace passado, sem sessão no cofre: zero chamadas HTTP!
    let report2 = client
        .sync_now(&storage, Some("00000000-0000-7000-8000-000000000099"))
        .unwrap();
    assert!(!report2.connected);
    assert!(server.requests().is_empty());

    // Com sessão mas sem workspace selecionado: zero chamadas HTTP!
    secrets
        .set_pauta_session(&sample_creds(
            &server.base_url,
            "tok",
            "ref",
            now_ms() + 600_000,
        ))
        .unwrap();
    let report3 = client.sync_now(&storage, None).unwrap();
    assert!(!report3.connected);
    assert!(server.requests().is_empty());
}

#[test]
fn fila_fifo_exclusao_remove_upsert_pendente_atomicamente_e_bloqueia_edicao_readonly() {
    let mut storage = Storage::open_in_memory().unwrap();
    assert_eq!(storage.schema_version().unwrap(), 4);

    let m = storage.create_meeting("Para excluir offline", TranscriptionMode::Live).unwrap();
    storage
        .mark_meeting_synced(
            &m.id,
            "00000000-0000-7000-8000-000000000099",
            "00000000-0000-7000-8000-000000000001",
            MeetingVisibility::Private,
            1,
        )
        .unwrap();
    storage.enqueue_sync_upsert(&m.id).unwrap();
    assert_eq!(storage.list_sync_queue().unwrap().len(), 1);
    assert_eq!(
        storage.list_sync_queue().unwrap()[0].operation,
        SyncOperation::UpsertMeeting
    );

    // Excluir reunião sincronizada remove atomicamente upsert_meeting e enfileira delete_meeting (R4.2).
    assert!(storage.delete_user_meeting(&m.id, true).unwrap());
    let queue = storage.list_sync_queue().unwrap();
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0].meeting_id, m.id);
    assert_eq!(queue[0].operation, SyncOperation::DeleteMeeting);

    // Grava cópia remote_readonly e confirma bloqueio de escrita/exclusão pelo usuário.
    storage
        .upsert_remote_readonly_meeting(&RemoteMeetingSnapshot {
            id: "remote-1".into(),
            workspace_id: "00000000-0000-7000-8000-000000000099".into(),
            owner_id: "00000000-0000-7000-8000-000000000002".into(),
            title: "Compartilhada".into(),
            visibility: MeetingVisibility::Shared,
            stt_provider: SttProvider::LocalWhisper,
            status: MeetingStatus::Transcribed,
            failed_stage: None,
            started_at_ms: 1_700_000_000_000,
            ended_at_ms: Some(1_700_000_060_000),
            duration_ms: 60_000,
            billable_duration_ms: 0,
            interrupted: false,
            sync_revision: 1,
            segments: vec![],
            gaps: vec![],
            note: Some(("Nota alheia".into(), 1)),
            latest_summary: None,
        })
        .unwrap();

    assert!(matches!(
        storage.rename_meeting("remote-1", "Hack"),
        Err(StorageError::ReadOnly)
    ));
    assert!(matches!(
        storage.save_meeting_notes("remote-1", "Hack"),
        Err(StorageError::ReadOnly)
    ));
    assert!(matches!(
        storage.delete_user_meeting("remote-1", true),
        Err(StorageError::ReadOnly)
    ));
}

#[test]
fn refresh_single_flight_serializa_chamadas_concorrentes_e_401_preserva_dados_locais() {
    let refresh_calls = Arc::new(AtomicUsize::new(0));
    let refresh_calls_srv = refresh_calls.clone();
    let server = MockServer::start(move |req| {
        if req.path == "/v1/auth/refresh" {
            let n = refresh_calls_srv.fetch_add(1, Ordering::SeqCst);
            thread::sleep(std::time::Duration::from_millis(60));
            if n == 0 {
                return (
                    200,
                    json!({
                        "accessToken": "tok_new_2",
                        "refreshToken": "ref_new_2",
                        "expiresAt": iso8601_utc(now_ms() + 600_000),
                    })
                    .to_string(),
                );
            }
            return (
                401,
                json!({ "error": { "code": "refresh_token_reused", "message": "Reused" } })
                    .to_string(),
            );
        }
        (404, "{}".into())
    });

    let secrets = Arc::new(MemorySecretStore::new());
    secrets
        .set_pauta_session(&sample_creds(&server.base_url, "tok_old_1", "ref_old_1", 1000))
        .unwrap();
    let client = Arc::new(SyncClient::new(
        secrets.clone(),
        Logger::new(Arc::new(MemoryLogSink::default())),
    ));

    // Duas threads solicitam refresh simultaneamente sobre o mesmo token expirado.
    let c1 = client.clone();
    let c2 = client.clone();
    let t1 = thread::spawn(move || c1.refresh_session_single_flight("tok_old_1"));
    let t2 = thread::spawn(move || c2.refresh_session_single_flight("tok_old_1"));

    let r1 = t1.join().unwrap().expect("t1 ok");
    let r2 = t2.join().unwrap().expect("t2 ok");
    assert_eq!(r1.access_token, "tok_new_2");
    assert_eq!(r2.access_token, "tok_new_2");
    // Apenas UMA chamada real a /v1/auth/refresh foi feita (single-flight)!
    assert_eq!(refresh_calls.load(Ordering::SeqCst), 1);

    // Agora simula 401 irrecuperável no refresh: limpa sessão mas preserva reuniões e sync_queue locais!
    let storage = Mutex::new(Storage::open_in_memory().unwrap());
    let m_id = {
        let mut s = storage.lock().unwrap();
        let m = s.create_meeting("Preservada", TranscriptionMode::Live).unwrap();
        s.enqueue_sync_upsert(&m.id).unwrap();
        m.id
    };

    secrets
        .set_pauta_session(&sample_creds(&server.base_url, "tok_bad", "ref_bad", 1000))
        .unwrap();
    let err = client
        .sync_now(&storage, Some("00000000-0000-7000-8000-000000000099"))
        .unwrap_err();
    assert!(matches!(err, SyncError::SessionExpired));
    assert!(secrets.get_pauta_session().unwrap().is_none());
    // Reunião local e item da sync_queue foram 100% preservados!
    assert!(storage.lock().unwrap().meeting(&m_id).unwrap().is_some());
    assert_eq!(storage.lock().unwrap().count_sync_queue().unwrap(), 1);
}

#[test]
fn ciclo_completo_sync_409_410_purga_revogada_e_zero_vazamento_em_logs() {
    let ws_id = "00000000-0000-7000-8000-000000000099";
    let user_id = "00000000-0000-7000-8000-000000000001";
    let peer_id = "00000000-0000-7000-8000-000000000002";

    let secret_transcript = "SEGREDO_TRANSCRICAO_PAUTA_991";
    let secret_note = "SEGREDO_NOTA_PAUTA_992";
    let secret_token = "TOKEN_SECRETO_PAUTA_993";

    let remote_shared_visible = Arc::new(std::sync::atomic::AtomicBool::new(true));
    let remote_shared_srv = remote_shared_visible.clone();

    let server = MockServer::start(move |req| {
        if req.method == "GET" && req.path == "/v1/auth/me" {
            return (
                200,
                json!({
                    "user": { "id": user_id, "email": "alice@example.com", "name": "Alice" },
                    "workspaces": [{ "id": ws_id, "name": "Time", "slug": "time", "role": "owner" }]
                })
                .to_string(),
            );
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-ok" {
            return (
                201,
                json!({
                    "meeting": {
                        "id": "m-ok",
                        "workspaceId": ws_id,
                        "ownerId": user_id,
                        "title": "OK",
                        "visibility": "private",
                        "sttProvider": "local_whisper",
                        "status": "transcribed",
                        "failedStage": null,
                        "startedAt": "2026-12-06T12:00:00.000Z",
                        "endedAt": "2026-12-06T12:10:00.000Z",
                        "durationMs": 600000,
                        "billableDurationMs": 0,
                        "interrupted": false,
                        "syncRevision": 1
                    }
                })
                .to_string(),
            );
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-ok/segments" {
            return (200, json!({ "segmentCount": 1, "gapCount": 0 }).to_string());
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-ok/notes" {
            return (200, json!({ "note": { "content": secret_note, "revision": 1 } }).to_string());
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-gone" {
            return (
                410,
                json!({ "error": { "code": "meeting_deleted", "message": "Excluída" } }).to_string(),
            );
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-conflict" {
            return (
                409,
                json!({ "error": { "code": "stale_revision", "message": "Obsoleta" } }).to_string(),
            );
        }
        if req.method == "GET" && req.path.starts_with("/v1/meetings?") {
            let mut items: Vec<Value> = vec![];
            if remote_shared_srv.load(Ordering::SeqCst) {
                items.push(json!({
                    "id": "m-shared-peer",
                    "workspaceId": ws_id,
                    "ownerId": peer_id,
                    "title": "Reunião do Colega",
                    "visibility": "shared",
                    "sttProvider": "local_whisper",
                    "status": "transcribed",
                    "failedStage": null,
                    "startedAt": "2026-12-06T13:00:00.000Z",
                    "endedAt": "2026-12-06T13:30:00.000Z",
                    "durationMs": 1800000,
                    "billableDurationMs": 0,
                    "interrupted": false,
                    "syncRevision": 2
                }));
            }
            return (200, json!({ "items": items, "nextCursor": null }).to_string());
        }
        if req.method == "GET" && req.path == "/v1/meetings/m-shared-peer" {
            return (
                200,
                json!({
                    "meeting": {
                        "id": "m-shared-peer",
                        "workspaceId": ws_id,
                        "ownerId": peer_id,
                        "title": "Reunião do Colega",
                        "visibility": "shared",
                        "sttProvider": "local_whisper",
                        "status": "transcribed",
                        "failedStage": null,
                        "startedAt": "2026-12-06T13:00:00.000Z",
                        "endedAt": "2026-12-06T13:30:00.000Z",
                        "durationMs": 1800000,
                        "billableDurationMs": 0,
                        "interrupted": false,
                        "syncRevision": 2
                    },
                    "segments": [{
                        "id": "seg-peer-1",
                        "startMs": 0,
                        "endMs": 1000,
                        "text": "Fala do colega",
                        "source": "system",
                        "speakerId": null,
                        "final": true
                    }],
                    "gaps": [],
                    "note": { "content": "Anotação do colega", "revision": 1 },
                    "latestSummary": null
                })
                .to_string(),
            );
        }
        (404, json!({ "error": { "code": "not_found", "message": "Não encontrado" } }).to_string())
    });

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("sync-test.sqlite3");
    let mut storage = Storage::open(&db_path).unwrap();

    // Insere 3 reuniões locais com IDs fixos via upsert helper ou create + rename;
    // aqui criamos direto com IDs conhecidos para testar 201, 410 e 409!
    for id in ["m-ok", "m-gone", "m-conflict"] {
        let m = storage.create_meeting(id, TranscriptionMode::Live).unwrap();
        // Renomeia id no banco de teste para casar com o mock server.
        storage.delete_meeting(&m.id).unwrap();
    }
    // Usa Storage::open + SQL direto para inserir os 3 registros válidos v4.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        for (id, title) in [("m-ok", "OK"), ("m-gone", "Gone"), ("m-conflict", "Conflict")] {
            conn.execute(
                "INSERT INTO meetings (id, title, status, mode, stt_provider, started_at_ms, duration_ms, updated_at_ms) \
                 VALUES (?1, ?2, 'transcribed', 'live', 'local_whisper', 1765022400000, 600000, 1765022400000)",
                rusqlite::params![id, title],
            )
            .unwrap();
        }
    }
    storage
        .save_segments(
            "m-ok",
            &[TranscriptSegment {
                id: "seg-ok-1".into(),
                start_ms: 0,
                end_ms: 1000,
                text: secret_transcript.into(),
                source: AudioSource::Microphone,
                is_final: true,
                speaker_id: None,
            }],
        )
        .unwrap();
    storage.save_meeting_notes("m-ok", secret_note).unwrap();

    let secrets = Arc::new(MemorySecretStore::new());
    secrets
        .set_pauta_session(&sample_creds(
            &server.base_url,
            secret_token,
            "ref_secret",
            now_ms() + 600_000,
        ))
        .unwrap();
    let sink = Arc::new(MemoryLogSink::default());
    let client = SyncClient::new(secrets.clone(), Logger::new(sink.clone()));

    let storage = Mutex::new(storage);
    let report1 = client.sync_now(&storage, Some(ws_id)).unwrap();
    assert!(report1.connected);
    assert_eq!(report1.pushed_meetings, 1);
    assert_eq!(report1.purged_deleted, 1);
    assert_eq!(report1.conflicts, 1);
    assert_eq!(report1.pulled_readonly, 1);
    assert_eq!(report1.purged_revoked, 0);

    // Confirma que requisições autenticadas enviaram Authorization: Bearer e corpo JSON válido.
    let captured = server.requests();
    assert!(
        captured
            .iter()
            .any(|r| r.path == "/v1/meetings/m-ok"
                && r.auth.as_deref() == Some(&format!("Bearer {secret_token}"))
                && r.body.contains("\"workspaceId\""))
    );

    // m-ok sincronizada (sync_revision = 1); m-gone removida (410); m-conflict preservada com aviso de conflito (409)!
    {
        let s = storage.lock().unwrap();
        assert_eq!(s.meeting("m-ok").unwrap().unwrap().sync_revision, 1);
        assert!(s.meeting("m-gone").unwrap().is_none());
        let conflict_m = s.meeting("m-conflict").unwrap().unwrap();
        assert!(conflict_m.sync_conflict.is_some());
        // sync_queue.last_error grava apenas código estruturado (nunca texto arbitrário do servidor).
        let q = s.list_sync_queue().unwrap();
        assert_eq!(q.len(), 1);
        assert_eq!(q[0].last_error.as_deref(), Some("stale_revision"));

        // m-shared-peer baixada como remote_readonly!
        let shared_m = s.meeting("m-shared-peer").unwrap().unwrap();
        assert!(shared_m.remote_readonly);
        assert_eq!(shared_m.visibility, MeetingVisibility::Shared);
    }

    // Agora o colega revoga o compartilhamento: ao reconectar e sincronizar, cópia remote_readonly é purgada imediatamente!
    remote_shared_visible.store(false, Ordering::SeqCst);
    let report2 = client.sync_now(&storage, Some(ws_id)).unwrap();
    assert_eq!(report2.purged_revoked, 1);
    assert!(storage.lock().unwrap().meeting("m-shared-peer").unwrap().is_none());
    // Verifica também que a reunião própria m-ok continua intacta!
    assert!(storage.lock().unwrap().meeting("m-ok").unwrap().is_some());

    // INV-12: nenhum segredo, transcrição ou nota vazou nos logs!
    let all_logs = sink.lines.lock().unwrap().join("\n");
    assert!(!all_logs.contains(secret_transcript));
    assert!(!all_logs.contains(secret_note));
    assert!(!all_logs.contains(secret_token));
}

#[test]
fn paginacao_incompleta_ciclica_nunca_purga_copias_autorizadas_e_lote_grande_e_dividido() {
    let ws_id = "00000000-0000-7000-8000-000000000099";
    let user_id = "00000000-0000-7000-8000-000000000001";
    let seg_put_calls = Arc::new(AtomicUsize::new(0));
    let seg_put_srv = seg_put_calls.clone();

    let server = MockServer::start(move |req| {
        if req.method == "GET" && req.path == "/v1/auth/me" {
            return (
                200,
                json!({
                    "user": { "id": user_id, "email": "alice@example.com", "name": "Alice" },
                    "workspaces": [{ "id": ws_id, "name": "Time", "slug": "time", "role": "owner" }]
                })
                .to_string(),
            );
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-big" {
            return (
                201,
                json!({
                    "meeting": {
                        "id": "m-big",
                        "workspaceId": ws_id,
                        "ownerId": user_id,
                        "title": "Grande",
                        "visibility": "private",
                        "sttProvider": "local_whisper",
                        "status": "transcribed",
                        "failedStage": null,
                        "startedAt": "2026-12-06T12:00:00.000Z",
                        "endedAt": "2026-12-06T12:10:00.000Z",
                        "durationMs": 600000,
                        "billableDurationMs": 0,
                        "interrupted": false,
                        "syncRevision": 1
                    }
                })
                .to_string(),
            );
        }
        if req.method == "PUT" && req.path == "/v1/meetings/m-big/segments" {
            seg_put_srv.fetch_add(1, Ordering::SeqCst);
            return (200, json!({ "segmentCount": 1, "gapCount": 0 }).to_string());
        }
        if req.method == "GET" && req.path.starts_with("/v1/meetings?") {
            // Simula cursor cíclico (paginação incompleta -> nunca deve purgar cópias existentes!).
            return (
                200,
                json!({ "items": [], "nextCursor": "cyclic-cursor-token" }).to_string(),
            );
        }
        (404, "{}".into())
    });

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("batch-test.sqlite3");
    let mut storage = Storage::open(&db_path).unwrap();
    // Reunião remota autorizada já existente no cache local.
    storage
        .upsert_remote_readonly_meeting(&RemoteMeetingSnapshot {
            id: "rem-keep".into(),
            workspace_id: ws_id.into(),
            owner_id: "other".into(),
            title: "Deve sobreviver a paginação incompleta".into(),
            visibility: MeetingVisibility::Workspace,
            stt_provider: SttProvider::LocalWhisper,
            status: MeetingStatus::Transcribed,
            failed_stage: None,
            started_at_ms: 1_700_000_000_000,
            ended_at_ms: None,
            duration_ms: 0,
            billable_duration_ms: 0,
            interrupted: false,
            sync_revision: 1,
            segments: vec![],
            gaps: vec![],
            note: None,
            latest_summary: None,
        })
        .unwrap();

    // Insere reunião local com 600 segmentos (> MAX_SEGMENTS_PER_BATCH = 250 -> exige >= 3 lotes).
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO meetings (id, title, status, mode, stt_provider, started_at_ms, duration_ms, updated_at_ms) \
             VALUES ('m-big', 'Grande', 'transcribed', 'live', 'local_whisper', 1765022400000, 600000, 1765022400000)",
            [],
        )
        .unwrap();
    }
    let big_segments: Vec<TranscriptSegment> = (0..600u64)
        .map(|i| TranscriptSegment {
            id: format!("seg-big-{i:04}"),
            start_ms: i * 1000,
            end_ms: i * 1000 + 800,
            text: format!("Segmento número {i}"),
            source: AudioSource::Microphone,
            is_final: true,
            speaker_id: None,
        })
        .collect();
    storage.save_segments("m-big", &big_segments).unwrap();

    let storage = Mutex::new(storage);
    let secrets = Arc::new(MemorySecretStore::new());
    secrets
        .set_pauta_session(&sample_creds(&server.base_url, "tok", "ref", now_ms() + 600_000))
        .unwrap();
    let client = SyncClient::new(secrets, Logger::new(Arc::new(MemoryLogSink::default())));

    let report = client.sync_now(&storage, Some(ws_id)).unwrap();
    assert_eq!(report.pushed_meetings, 1);
    assert_eq!(report.purged_revoked, 0);
    // 600 segmentos divididos em pelo menos 3 lotes (250 + 250 + 100).
    assert!(seg_put_calls.load(Ordering::SeqCst) >= 3);
    // Paginação incompleta preservou cópia autorizada rem-keep!
    assert!(storage.lock().unwrap().meeting("rem-keep").unwrap().is_some());
}

#[test]
fn paginacao_com_cursor_vazio_nao_purga_copias_autorizadas() {
    let ws_id = "ws-empty-cursor";
    let server = MockServer::start(move |req| {
        if req.method == "GET" && req.path == "/v1/auth/me" {
            return (
                200,
                json!({
                    "user": { "id": "u-1", "email": "a@b.com", "name": "Alice" },
                    "workspaces": [{ "id": ws_id, "name": "WS", "slug": "ws", "role": "owner" }]
                })
                .to_string(),
            );
        }
        if req.method == "GET" && req.path.starts_with("/v1/meetings?") {
            // Cursor vazio `Some("")` indica resposta incompleta/malformada -> NUNCA pode purgar!
            return (200, json!({ "items": [], "nextCursor": "" }).to_string());
        }
        (404, "{}".into())
    });

    let mut storage = Storage::open_in_memory().unwrap();
    storage
        .upsert_remote_readonly_meeting(&RemoteMeetingSnapshot {
            id: "rem-empty-cursor".into(),
            workspace_id: ws_id.into(),
            owner_id: "other".into(),
            title: "Deve sobreviver a nextCursor vazio".into(),
            visibility: MeetingVisibility::Workspace,
            stt_provider: SttProvider::LocalWhisper,
            status: MeetingStatus::Transcribed,
            failed_stage: None,
            started_at_ms: 1_700_000_000_000,
            ended_at_ms: None,
            duration_ms: 0,
            billable_duration_ms: 0,
            interrupted: false,
            sync_revision: 1,
            segments: vec![],
            gaps: vec![],
            note: None,
            latest_summary: None,
        })
        .unwrap();

    let storage = Mutex::new(storage);
    let secrets = Arc::new(MemorySecretStore::new());
    secrets
        .set_pauta_session(&sample_creds(&server.base_url, "tok", "ref", now_ms() + 600_000))
        .unwrap();
    let client = SyncClient::new(secrets, Logger::new(Arc::new(MemoryLogSink::default())));

    let report = client.sync_now(&storage, Some(ws_id)).unwrap();
    assert_eq!(report.purged_revoked, 0);
    assert!(
        storage
            .lock()
            .unwrap()
            .meeting("rem-empty-cursor")
            .unwrap()
            .is_some()
    );
}

fn serialize_batch_len(
    seg_batch: &[TranscriptSegment],
    gap_batch: &[pauta_desktop::capture::CaptureGap],
) -> usize {
    let body = json!({
        "segments": seg_batch.iter().map(|s| json!({
            "id": s.id,
            "startMs": s.start_ms,
            "endMs": s.end_ms,
            "text": s.text,
            "source": s.source.as_str(),
            "speakerId": s.speaker_id,
            "final": s.is_final,
        })).collect::<Vec<_>>(),
        "gaps": gap_batch.iter().map(|g| json!({
            "id": g.id,
            "kind": g.kind.as_str(),
            "source": g.source.as_str(),
            "startMs": g.start_ms,
            "durationMs": g.duration_ms,
            "reason": g.reason,
        })).collect::<Vec<_>>(),
    });
    serde_json::to_vec(&body).unwrap().len()
}

#[test]
fn lotes_de_segmentos_respeitam_256kib_real_com_caracteres_de_controle() {
    // Cada caractere '\u{0000}' expande para 6 bytes em JSON ("\u0000").
    // Dois segmentos de 25.000 caracteres somam ~300 KiB em JSON (> 256 KiB),
    // mesmo que `len * 2` estimasse apenas ~100 KiB.
    let segments: Vec<TranscriptSegment> = (0..2u64)
        .map(|i| TranscriptSegment {
            id: format!("seg-ctrl-{i}"),
            start_ms: i * 1000,
            end_ms: i * 1000 + 500,
            text: "\u{0000}".repeat(25_000),
            source: AudioSource::Microphone,
            is_final: true,
            speaker_id: None,
        })
        .collect();

    let batches = split_segments_and_gaps_into_batches(&segments, &[]).unwrap();
    assert_eq!(batches.len(), 2);
    for (s_batch, g_batch) in batches {
        let real_len = serialize_batch_len(s_batch, g_batch);
        assert!(
            real_len <= MAX_SEGMENTS_BATCH_BYTES,
            "lote excedeu 256 KiB reais: {real_len} > {MAX_SEGMENTS_BATCH_BYTES}"
        );
    }

    // Caso de item único que sozinho (+ envelope JSON) excede 256 KiB: deve ser rejeitado explicitamente.
    let oversized_seg = [TranscriptSegment {
        id: "seg-too-big".into(),
        start_ms: 0,
        end_ms: 500,
        text: "\u{0000}".repeat(50_000),
        source: AudioSource::Microphone,
        is_final: true,
        speaker_id: None,
    }];
    assert!(matches!(
        split_segments_and_gaps_into_batches(&oversized_seg, &[]),
        Err(SyncError::PayloadTooLarge)
    ));

    let oversized_gap = [pauta_desktop::capture::CaptureGap {
        id: "gap-too-big".into(),
        kind: pauta_desktop::capture::CaptureGapKind::StreamDrop,
        source: AudioSource::System,
        start_ms: 0,
        duration_ms: 500,
        reason: "\u{0000}".repeat(50_000),
    }];
    assert!(matches!(
        split_segments_and_gaps_into_batches(&[], &oversized_gap),
        Err(SyncError::PayloadTooLarge)
    ));
}

#[test]
fn sync_rejeita_reuniao_com_segmento_acima_de_256kib_sem_disparar_put() {
    let ws_id = "ws-oversized";
    let put_calls = Arc::new(AtomicUsize::new(0));
    let put_calls_srv = Arc::clone(&put_calls);
    let server = MockServer::start(move |req| {
        if req.method == "GET" && req.path == "/v1/auth/me" {
            return (
                200,
                json!({
                    "user": { "id": "u-1", "email": "a@b.com", "name": "Alice" },
                    "workspaces": [{ "id": ws_id, "name": "WS", "slug": "ws", "role": "owner" }]
                })
                .to_string(),
            );
        }
        if req.method == "PUT" {
            put_calls_srv.fetch_add(1, Ordering::SeqCst);
            return (200, "{}".into());
        }
        if req.method == "GET" && req.path.starts_with("/v1/meetings?") {
            return (200, json!({ "items": [], "nextCursor": null }).to_string());
        }
        (404, "{}".into())
    });

    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("oversized.sqlite3");
    let mut storage = Storage::open(&db_path).unwrap();
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute(
            "INSERT INTO meetings (id, title, status, mode, stt_provider, started_at_ms, duration_ms, updated_at_ms) \
             VALUES ('m-oversized', 'Gigante', 'transcribed', 'live', 'local_whisper', 1765022400000, 1000, 1765022400000)",
            [],
        )
        .unwrap();
    }
    storage
        .save_segments(
            "m-oversized",
            &[TranscriptSegment {
                id: "seg-giant".into(),
                start_ms: 0,
                end_ms: 500,
                text: "\u{0000}".repeat(50_000),
                source: AudioSource::Microphone,
                is_final: true,
                speaker_id: None,
            }],
        )
        .unwrap();

    let storage = Mutex::new(storage);
    let secrets = Arc::new(MemorySecretStore::new());
    secrets
        .set_pauta_session(&sample_creds(&server.base_url, "tok", "ref", now_ms() + 600_000))
        .unwrap();
    let client = SyncClient::new(secrets, Logger::new(Arc::new(MemoryLogSink::default())));

    let report = client.sync_now(&storage, Some(ws_id)).unwrap();
    assert_eq!(report.pushed_meetings, 0);
    assert_eq!(report.pending_remaining, 1);
    assert_eq!(put_calls.load(Ordering::SeqCst), 0);
    let queue = storage.lock().unwrap().list_sync_queue().unwrap();
    assert_eq!(queue.len(), 1);
    assert_eq!(queue[0].last_error.as_deref(), Some("payload_too_large"));
}

proptest! {
    #[test]
    fn propriedade_split_segments_and_gaps_preserva_ordem_e_respeita_limites(
        seg_count in 0usize..120,
        gap_count in 0usize..60,
        seg_ctrl_len in 0usize..800,
        gap_ctrl_len in 0usize..400,
        inject_oversized in any::<bool>(),
    ) {
        let mut segments: Vec<TranscriptSegment> = (0..seg_count)
            .map(|i| {
                let ch = match i % 4 {
                    0 => "\u{0000}",
                    1 => "\u{001f}",
                    2 => "\"\\",
                    _ => "é",
                };
                TranscriptSegment {
                    id: format!("s-{i}"),
                    start_ms: (i as u64) * 100,
                    end_ms: (i as u64) * 100 + 50,
                    text: ch.repeat((i % 5) * (seg_ctrl_len / 4 + 1)),
                    source: AudioSource::Microphone,
                    is_final: true,
                    speaker_id: None,
                }
            })
            .collect();
        let gaps: Vec<pauta_desktop::capture::CaptureGap> = (0..gap_count)
            .map(|i| pauta_desktop::capture::CaptureGap {
                id: format!("g-{i}"),
                kind: pauta_desktop::capture::CaptureGapKind::StreamDrop,
                source: AudioSource::System,
                start_ms: (i as u64) * 200,
                duration_ms: 100,
                reason: "\u{0007}".repeat((i % 4) * (gap_ctrl_len / 3 + 1)),
            })
            .collect();

        if inject_oversized {
            segments.push(TranscriptSegment {
                id: "s-oversized".into(),
                start_ms: 999_999,
                end_ms: 1_000_000,
                text: "\u{0000}".repeat(45_000),
                source: AudioSource::Microphone,
                is_final: true,
                speaker_id: None,
            });
        }

        let res = split_segments_and_gaps_into_batches(&segments, &gaps);
        if inject_oversized {
            prop_assert!(matches!(res, Err(SyncError::PayloadTooLarge)));
            return Ok(());
        }
        let batches = res.unwrap();
        let mut flat_seg_ids = Vec::new();
        let mut flat_gap_ids = Vec::new();
        for (s_batch, g_batch) in batches {
            prop_assert!(s_batch.len() <= MAX_SEGMENTS_PER_BATCH);
            prop_assert!(g_batch.len() <= MAX_GAPS_PER_BATCH);
            prop_assert!(!s_batch.is_empty() || !g_batch.is_empty());
            let real_len = serialize_batch_len(s_batch, g_batch);
            prop_assert!(
                real_len <= MAX_SEGMENTS_BATCH_BYTES,
                "lote excedeu limite real de bytes: {} > {}",
                real_len,
                MAX_SEGMENTS_BATCH_BYTES
            );
            for s in s_batch {
                flat_seg_ids.push(s.id.clone());
            }
            for g in g_batch {
                flat_gap_ids.push(g.id.clone());
            }
        }
        let expected_segs: Vec<String> = segments.iter().map(|s| s.id.clone()).collect();
        let expected_gaps: Vec<String> = gaps.iter().map(|g| g.id.clone()).collect();
        prop_assert_eq!(flat_seg_ids, expected_segs);
        prop_assert_eq!(flat_gap_ids, expected_gaps);
    }
}

#[test]
fn purge_revoked_remote_readonly_limpa_outro_workspace_e_mantem_proprias() {
    let mut storage = Storage::open_in_memory().unwrap();
    let own = storage.create_meeting("Minha", TranscriptionMode::Live).unwrap();

    for (id, ws) in [("rem-a", "ws-1"), ("rem-b", "ws-2")] {
        storage
            .upsert_remote_readonly_meeting(&RemoteMeetingSnapshot {
                id: id.into(),
                workspace_id: ws.into(),
                owner_id: "other".into(),
                title: id.into(),
                visibility: MeetingVisibility::Workspace,
                stt_provider: SttProvider::LocalWhisper,
                status: MeetingStatus::Transcribed,
                failed_stage: None,
                started_at_ms: 1_700_000_000_000,
                ended_at_ms: None,
                duration_ms: 0,
                billable_duration_ms: 0,
                interrupted: false,
                sync_revision: 1,
                segments: vec![],
                gaps: vec![],
                note: None,
                latest_summary: None,
            })
            .unwrap();
    }

    let mut active = HashSet::new();
    active.insert("rem-a".to_owned());
    let purged = storage
        .purge_revoked_remote_readonly(Some("ws-1"), &active)
        .unwrap();
    assert_eq!(purged, vec!["rem-b".to_owned()]);
    assert!(storage.meeting("rem-a").unwrap().is_some());
    assert!(storage.meeting("rem-b").unwrap().is_none());
    assert!(storage.meeting(&own.id).unwrap().is_some());
}

#[test]
fn apply_workspace_change_and_purge_e_atomico_em_erro_e_sucesso() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("atomic-ws.sqlite3");
    let mut storage = Storage::open(&db_path).unwrap();
    let own = storage.create_meeting("Minha", TranscriptionMode::Live).unwrap();
    storage.set_setting("pauta_workspace_id", "ws-old").unwrap();
    storage
        .upsert_remote_readonly_meeting(&RemoteMeetingSnapshot {
            id: "rem-old".into(),
            workspace_id: "ws-old".into(),
            owner_id: "other".into(),
            title: "Remota antiga".into(),
            visibility: MeetingVisibility::Workspace,
            stt_provider: SttProvider::LocalWhisper,
            status: MeetingStatus::Transcribed,
            failed_stage: None,
            started_at_ms: 1_700_000_000_000,
            ended_at_ms: None,
            duration_ms: 0,
            billable_duration_ms: 0,
            interrupted: false,
            sync_revision: 1,
            segments: vec![],
            gaps: vec![],
            note: None,
            latest_summary: None,
        })
        .unwrap();

    // Injeta falha durante atualização de app_settings para provar rollback atômico da purga.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            "CREATE TRIGGER fail_ws_role BEFORE INSERT ON app_settings \
             WHEN NEW.key = 'pauta_workspace_role' \
             BEGIN SELECT RAISE(ABORT, 'simulated failure'); END;",
        )
        .unwrap();
    }

    let err = storage
        .apply_workspace_change_and_purge(
            &[
                ("pauta_workspace_id", "ws-new"),
                ("pauta_workspace_role", "owner"),
            ],
            &[],
            Some("ws-new"),
        )
        .unwrap_err();
    assert!(matches!(err, StorageError::Sqlite(_)));
    // Nenhum estado parcial foi persistido: workspace permanece ws-old e rem-old sobrevive.
    assert_eq!(
        storage.get_setting("pauta_workspace_id").unwrap().as_deref(),
        Some("ws-old")
    );
    assert!(storage.meeting("rem-old").unwrap().is_some());
    assert!(storage.meeting(&own.id).unwrap().is_some());

    // Remove gatilho de erro: agora purga e troca de workspace cometem atomicamente.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch("DROP TRIGGER fail_ws_role;").unwrap();
    }
    let purged = storage
        .apply_workspace_change_and_purge(
            &[
                ("pauta_workspace_id", "ws-new"),
                ("pauta_workspace_role", "owner"),
            ],
            &[],
            Some("ws-new"),
        )
        .unwrap();
    assert_eq!(purged, vec!["rem-old".to_owned()]);
    assert_eq!(
        storage.get_setting("pauta_workspace_id").unwrap().as_deref(),
        Some("ws-new")
    );
    assert!(storage.meeting("rem-old").unwrap().is_none());
    assert!(storage.meeting(&own.id).unwrap().is_some());
}

// ---------------------------------------------------------------------------
// Spec 006 — Fatia 1: busca textual e revalidação das fontes de um turno.

mod search {
    use super::*;
    use pauta_desktop::sync::{SearchAccount, SearchSourceRef};

    const WS: &str = "00000000-0000-7000-8000-0000000000aa";
    const MEETING: &str = "0193a000-0000-7000-8000-00000000c0de";
    const QUERY_CANARY: &str = "consultacanaria5531";
    const TEXT_CANARY: &str = "segmentocanario8802";

    fn account(server: &MockServer) -> SearchAccount {
        SearchAccount {
            user_id: "00000000-0000-7000-8000-000000000001".into(),
            api_base_url: server.base_url.clone(),
        }
    }

    fn connected_client(server: &MockServer) -> (SyncClient, Arc<MemoryLogSink>) {
        let secrets = Arc::new(MemorySecretStore::new());
        secrets
            .set_pauta_session(&sample_creds(
                &server.base_url,
                "tok-busca",
                "ref",
                now_ms() + 600_000,
            ))
            .unwrap();
        let sink = Arc::new(MemoryLogSink::default());
        (SyncClient::new(secrets, Logger::new(sink.clone())), sink)
    }

    fn hits_body(meeting_id: &str) -> String {
        json!({
            "items": [{
                "meetingId": meeting_id,
                "meetingTitle": "Renovação do contrato",
                "meetingStartedAt": "2026-12-07T10:00:00.000Z",
                "segmentId": "seg-prazo",
                "startMs": 65_000,
                "endMs": 69_000,
                "text": format!("O prazo ficou para março. {TEXT_CANARY}"),
                "truncated": false
            }]
        })
        .to_string()
    }

    #[test]
    fn nova_fonte_busca_detalhe_atual_e_revalida_antes_de_devolver_a_transcricao() {
        let allowed = Arc::new(std::sync::atomic::AtomicBool::new(true));
        let allow_revalidation = allowed.clone();
        let server = MockServer::start(move |request| {
            if request.method == "GET" && request.path == format!("/v1/meetings/{MEETING}") {
                return (200, json!({
                    "meeting": {
                        "id": MEETING, "workspaceId": WS, "ownerId": "owner-synthetic",
                        "title": "Reunião disponível no servidor", "visibility": "workspace",
                        "sttProvider": "local_whisper", "status": "transcribed",
                        "startedAt": "2026-12-07T10:00:00.000Z", "durationMs": 69_000,
                        "billableDurationMs": 0, "interrupted": false, "syncRevision": 4
                    },
                    "segments": [{
                        "id": "seg-prazo", "startMs": 65_000, "endMs": 69_000,
                        "text": TEXT_CANARY, "source": "system", "final": true
                    }],
                    "gaps": []
                }).to_string());
            }
            assert_eq!(request.path, "/v1/search/revalidate");
            if allow_revalidation.load(std::sync::atomic::Ordering::SeqCst) {
                (204, String::new())
            } else {
                (404, "{}".into())
            }
        });
        let (client, sink) = connected_client(&server);
        let source = SearchSourceRef {
            meeting_id: MEETING.into(),
            segment_id: "seg-prazo".into(),
        };

        let detail = client.get_search_source(&account(&server), WS, &source).unwrap();
        assert!(detail.meeting.remote_readonly);
        assert_eq!(detail.segments[0].start_ms, 65_000);
        assert_eq!(detail.segments[0].text, TEXT_CANARY);
        assert_eq!(server.requests().len(), 2);
        assert!(!sink.lines.lock().unwrap().join("\n").contains(TEXT_CANARY));

        allowed.store(false, std::sync::atomic::Ordering::SeqCst);
        assert_eq!(
            client.get_search_source(&account(&server), WS, &source).unwrap_err().code(),
            "not_found"
        );
    }

    #[test]
    fn busca_envia_pergunta_no_corpo_e_devolve_fonte_sem_logar_conteudo() {
        let server = MockServer::start(|req| {
            if req.path == "/v1/search" {
                (200, hits_body(MEETING))
            } else {
                (404, "{}".into())
            }
        });
        let (client, sink) = connected_client(&server);
        let question = format!("Qual é o prazo? {QUERY_CANARY}");
        let hits = client
            .search_meeting(&account(&server), WS, MEETING, &question)
            .unwrap();
        assert_eq!(hits.len(), 1);
        assert_eq!(hits[0].segment_id, "seg-prazo");
        assert_eq!(hits[0].start_ms, 65_000);
        assert_eq!(hits[0].meeting_title, "Renovação do contrato");

        let reqs = server.requests();
        assert_eq!(reqs.len(), 1);
        assert_eq!(reqs[0].method, "POST");
        assert_eq!(reqs[0].path, "/v1/search");
        assert_eq!(reqs[0].auth.as_deref(), Some("Bearer tok-busca"));
        let body: Value = serde_json::from_str(&reqs[0].body).unwrap();
        assert_eq!(
            body,
            json!({ "workspaceId": WS, "meetingIds": [MEETING], "query": question })
        );

        let logs = sink.lines.lock().unwrap().join("\n");
        assert!(!logs.contains(QUERY_CANARY));
        assert!(!logs.contains(TEXT_CANARY));
        assert!(!logs.contains("tok-busca"));
    }

    #[test]
    fn busca_sem_sessao_nao_faz_rede_e_404_vira_erro_uniforme() {
        let server = MockServer::start(|_| {
            (
                404,
                json!({ "error": { "code": "not_found", "message": "x" } }).to_string(),
            )
        });
        let secrets = Arc::new(MemorySecretStore::new());
        let offline = SyncClient::new(secrets, Logger::new(Arc::new(MemoryLogSink::default())));
        assert!(matches!(
            offline.search_meeting(&account(&server), WS, MEETING, "prazo"),
            Err(SyncError::NotConnected)
        ));
        assert!(matches!(
            offline.revalidate_sources(
                &account(&server),
                WS,
                &[SearchSourceRef {
                    meeting_id: MEETING.into(),
                    segment_id: "s".into()
                }]
            ),
            Err(SyncError::NotConnected)
        ));
        assert!(server.requests().is_empty());

        let (client, _) = connected_client(&server);
        let err = client
            .search_meeting(&account(&server), WS, MEETING, "prazo")
            .unwrap_err();
        assert_eq!(err.code(), "not_found");
    }

    #[test]
    fn revalidacao_confirma_com_204_e_recusa_com_404() {
        let status = Arc::new(Mutex::new(204u16));
        let status_clone = status.clone();
        let server = MockServer::start(move |req| {
            assert_eq!(req.path, "/v1/search/revalidate");
            let code = *status_clone.lock().unwrap();
            if code == 204 {
                (204, String::new())
            } else {
                (
                    404,
                    json!({ "error": { "code": "not_found", "message": "x" } }).to_string(),
                )
            }
        });
        let (client, _) = connected_client(&server);
        let sources = vec![
            SearchSourceRef {
                meeting_id: MEETING.into(),
                segment_id: "seg-prazo".into(),
            },
            SearchSourceRef {
                meeting_id: MEETING.into(),
                segment_id: "seg-orcamento".into(),
            },
        ];
        client
            .revalidate_sources(&account(&server), WS, &sources)
            .unwrap();
        let body: Value = serde_json::from_str(&server.requests()[0].body).unwrap();
        assert_eq!(
            body,
            json!({
                "workspaceId": WS,
                "sources": [
                    { "meetingId": MEETING, "segmentId": "seg-prazo" },
                    { "meetingId": MEETING, "segmentId": "seg-orcamento" }
                ]
            })
        );

        *status.lock().unwrap() = 404;
        assert_eq!(
            client
                .revalidate_sources(&account(&server), WS, &sources)
                .unwrap_err()
                .code(),
            "not_found"
        );
    }

    /// Fatia 2: sem `meetingIds` a busca é global; com eles, a seleção vai inteira no corpo.
    #[test]
    fn busca_global_omite_meeting_ids_e_selecao_envia_a_lista_no_corpo() {
        let server = MockServer::start(|req| {
            if req.path == "/v1/search" {
                (200, hits_body(MEETING))
            } else {
                (404, "{}".into())
            }
        });
        let (client, sink) = connected_client(&server);
        let question = format!("cláusula de reajuste {QUERY_CANARY}");
        let global = client
            .search(&account(&server), WS, None, &question)
            .unwrap();
        assert_eq!(global[0].segment_id, "seg-prazo");
        let selection = vec![
            MEETING.to_owned(),
            "0193a000-0000-7000-8000-00000000beef".to_owned(),
        ];
        client
            .search(&account(&server), WS, Some(&selection), &question)
            .unwrap();

        let reqs = server.requests();
        assert_eq!(reqs.len(), 2);
        let global_body: Value = serde_json::from_str(&reqs[0].body).unwrap();
        assert_eq!(global_body, json!({ "workspaceId": WS, "query": question }));
        let selection_body: Value = serde_json::from_str(&reqs[1].body).unwrap();
        assert_eq!(
            selection_body,
            json!({
                "workspaceId": WS,
                "meetingIds": [MEETING, "0193a000-0000-7000-8000-00000000beef"],
                "query": question
            })
        );
        let logs = sink.lines.lock().unwrap().join(
            "
",
        );
        assert!(!logs.contains(QUERY_CANARY));
        assert!(!logs.contains(TEXT_CANARY));
    }

    #[test]
    fn busca_recusa_resposta_malformada_da_api() {
        let server =
            MockServer::start(|_| (200, json!({ "items": [{ "meetingId": 1 }] }).to_string()));
        let (client, _) = connected_client(&server);
        assert!(matches!(
            client.search_meeting(&account(&server), WS, MEETING, "prazo"),
            Err(SyncError::InvalidResponse)
        ));
    }

    proptest! {
        #![proptest_config(ProptestConfig { cases: 16, failure_persistence: None, ..ProptestConfig::default() })]
        #[test]
        fn busca_nao_envia_conteudo_para_conta_ou_endpoint_substituido(question in "[a-z]{1,40}") {
            let server = MockServer::start(|_| (200, hits_body(MEETING)));
            let (client, _) = connected_client(&server);
            let mut changed_user = account(&server);
            changed_user.user_id = "00000000-0000-7000-8000-000000000002".into();
            let mut changed_server = account(&server);
            changed_server.api_base_url.push_str("/other");

            for stale_account in [changed_user, changed_server] {
                prop_assert!(matches!(
                    client.search_meeting(&stale_account, WS, MEETING, &question),
                    Err(SyncError::AccountChanged)
                ));
                prop_assert!(matches!(
                    client.search(&stale_account, WS, None, &question),
                    Err(SyncError::AccountChanged)
                ));
                let result = client.revalidate_sources(&stale_account, WS, &[SearchSourceRef {
                        meeting_id: MEETING.into(), segment_id: "seg-prazo".into()
                    }]);
                prop_assert!(matches!(result, Err(SyncError::AccountChanged)));
            }
            prop_assert!(server.requests().is_empty());
        }
    }
}

mod automation_ui {
    use super::*;
    use pauta_desktop::sync::{AutomationRequest, SearchAccount};

    const WS: &str = "00000000-0000-7000-8000-0000000000aa";
    const RUN: &str = "00000000-0000-7000-8000-0000000000bb";

    fn connected(server: &MockServer) -> (SyncClient, SearchAccount, Arc<MemoryLogSink>) {
        let secrets = Arc::new(MemorySecretStore::new());
        let credentials = sample_creds(&server.base_url, "token-sintetico", "ref", now_ms() + 600_000);
        let account = SearchAccount {
            user_id: credentials.user_id.clone(),
            api_base_url: credentials.api_base_url.clone(),
        };
        secrets.set_pauta_session(&credentials).unwrap();
        let sink = Arc::new(MemoryLogSink::default());
        (SyncClient::new(secrets, Logger::new(sink.clone())), account, sink)
    }

    #[test]
    fn aprova_somente_no_workspace_e_na_conta_da_revisao() {
        let server = MockServer::start(|_| (200, r#"{"run":{"id":"synthetic"}}"#.into()));
        let (client, account, sink) = connected(&server);
        let approve = || AutomationRequest::Approve {
            id: RUN.into(),
            clickup_assignee_id: Some("404".into()),
        };
        let other = SearchAccount { user_id: "different-account".into(), ..account.clone() };
        assert!(matches!(client.automation_request(&other, WS, approve()), Err(SyncError::AccountChanged)));
        assert!(server.requests().is_empty());
        let result = client.automation_request(&account, WS, approve()).unwrap();
        assert_eq!(result["run"]["id"], "synthetic");
        let requests = server.requests();
        assert_eq!(requests.len(), 1);
        let request = &requests[0];
        assert_eq!(request.method, "POST");
        assert_eq!(request.path, format!("/v1/automation-runs/{RUN}/approve?workspaceId={WS}"));
        assert_eq!(request.auth.as_deref(), Some("Bearer token-sintetico"));
        assert_eq!(serde_json::from_str::<Value>(&request.body).unwrap(), json!({ "clickupAssigneeId": "404" }));
        assert!(!sink.lines.lock().unwrap().join("\n").contains("token-sintetico"));
    }

    proptest! {
        #[test]
        fn rejeita_identificadores_arbitrarios_sem_rede(segment in "[a-zA-Z0-9]{1,24}") {
            let server = MockServer::start(|_| (200, "{}".into()));
            let (client, account, _) = connected(&server);
            let invalid = format!("{RUN}/{segment}");
            prop_assert!(client.automation_request(
                &account, WS, AutomationRequest::Review { id: invalid.clone() },
            ).is_err(), "ID de execução inválido");
            prop_assert!(client.automation_request(
                &account, &invalid, AutomationRequest::ListRuns { cursor: None },
            ).is_err(), "ID de workspace inválido");
            prop_assert!(client.automation_request(
                &account, WS, AutomationRequest::ListRules { cursor: Some(invalid) },
            ).is_err(), "cursor inválido");
            prop_assert!(server.requests().is_empty());
        }
    }
}
