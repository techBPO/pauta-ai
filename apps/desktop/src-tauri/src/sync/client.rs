//! Cliente HTTP da conta Pauta e motor de sincronização FIFO (Spec 005 — R4.1, R4.2).

use std::collections::HashSet;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use serde::{Deserialize, Serialize};
use serde_json::{Value, json};

use crate::ai::{ActionItemStatus, SummaryActionItem, SummaryDecision, SummaryVersion};
use crate::capture::{AudioSource, CaptureGap, CaptureGapKind};
use crate::logging::{LogValue, Logger};
use crate::secrets::{PautaSessionCredentials, SecretError, SecretStore};
use crate::state::{FailureStage, MeetingStatus, TranscriptionMode};
use crate::storage::{
    MeetingDetailDto, MeetingDto, MeetingVisibility, RemoteMeetingSnapshot, Storage, StorageError,
    SyncOperation, iso8601_utc, now_ms, parse_iso8601_utc_ms,
};
use crate::stt::{SttProvider, TranscriptSegment};

const REFRESH_SKEW_MS: u64 = 30_000;
/// Limite seguro por requisição `PUT /v1/meetings/:id/segments` (API aceita até 5.000 segmentos,
/// 2.000 lacunas e 1 MiB de corpo; 250 itens / 256 KiB mantém folga ampla).
pub const MAX_SEGMENTS_PER_BATCH: usize = 250;
pub const MAX_GAPS_PER_BATCH: usize = 250;
pub const MAX_SEGMENTS_BATCH_BYTES: usize = 256 * 1024;
const MAX_RECONCILE_PAGES: usize = 500;

fn zero_string(s: &mut String) {
    unsafe {
        for b in s.as_bytes_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    s.clear();
}

#[derive(Debug, thiserror::Error)]
pub enum SyncError {
    #[error("endereço do servidor inválido (use https:// ou http://localhost/127.0.0.1)")]
    InvalidBaseUrl,
    #[error("nenhuma conta Pauta conectada")]
    NotConnected,
    #[error("sua sessão expirou; entre novamente para retomar a sincronização (seus dados locais foram preservados)")]
    SessionExpired,
    #[error("a conta Pauta mudou durante a operação")]
    AccountChanged,
    #[error("acesso ao workspace ativo foi revogado")]
    WorkspaceAccessRevoked,
    #[error("um trecho ou lacuna da reunião excede o limite de tamanho da sincronização")]
    PayloadTooLarge,
    #[error("{message}")]
    Api {
        status: u16,
        code: String,
        message: &'static str,
    },
    #[error("não foi possível conectar ao servidor do Pauta")]
    Network,
    #[error("resposta inesperada do servidor")]
    InvalidResponse,
    #[error(transparent)]
    Secret(#[from] SecretError),
    #[error(transparent)]
    Storage(#[from] StorageError),
}

impl SyncError {
    pub fn code(&self) -> &'static str {
        match self {
            SyncError::InvalidBaseUrl => "invalid_base_url",
            SyncError::NotConnected => "not_connected",
            SyncError::SessionExpired => "session_expired",
            SyncError::AccountChanged => "chat_scope_changed",
            SyncError::WorkspaceAccessRevoked => "workspace_access_revoked",
            SyncError::PayloadTooLarge => "payload_too_large",
            SyncError::Api { status, code, .. } => match (status, code.as_str()) {
                (_, "stale_revision") => "stale_revision",
                (_, "meeting_deleted") => "meeting_deleted",
                (_, "email_already_registered") => "email_already_registered",
                (_, "invalid_credentials") => "invalid_credentials",
                (_, "slug_conflict") => "slug_conflict",
                (400, _) => "validation_error",
                (401, _) => "unauthorized",
                (403, _) => "forbidden",
                (404, _) => "not_found",
                (409, _) => "conflict",
                (410, _) => "meeting_deleted",
                _ => "api_error",
            },
            SyncError::Network => "network_error",
            SyncError::InvalidResponse => "invalid_response",
            SyncError::Secret(e) => e.code(),
            SyncError::Storage(e) => e.code(),
        }
    }
}

fn static_api_error_message(status: u16, code: &str) -> &'static str {
    match (status, code) {
        (_, "invalid_credentials") => "E-mail ou senha inválidos.",
        (_, "email_already_registered") => "Este e-mail já está cadastrado.",
        (_, "slug_conflict") => "Este identificador (slug) de workspace já está em uso.",
        (_, "stale_revision") => "Existe uma revisão mais recente no servidor para este item.",
        (_, "meeting_deleted") => "Esta reunião já foi excluída permanentemente no servidor.",
        (400, _) => "Os dados enviados foram recusados pelo servidor (validação).",
        (401, _) => "Autenticação recusada pelo servidor.",
        (403, _) => "Sem permissão para executar esta operação no workspace.",
        (404, _) => "Recurso não encontrado no servidor.",
        (409, _) => "Conflito detectado ao sincronizar com o servidor.",
        (410, _) => "Esta reunião já foi excluída permanentemente no servidor.",
        (413, _) => "O lote enviado excede o limite de tamanho do servidor.",
        (429, _) => "Muitas requisições ao servidor; aguarde e tente novamente.",
        _ => "Erro inesperado ao comunicar com o servidor do Pauta.",
    }
}

/// Valida e normaliza a URL base da API: exige `https://` ou loopback local (`localhost`/`127.0.0.1`/`[::1]`),
/// rejeitando userinfo (`@`), query (`?`), fragment (`#`) e caracteres de controle.
pub fn validate_api_base_url(raw: &str) -> Result<String, SyncError> {
    let trimmed = raw.trim().trim_end_matches('/');
    if trimmed.is_empty()
        || trimmed.len() > 256
        || trimmed
            .bytes()
            .any(|b| b <= 0x20 || b == 0x7F || matches!(b, b'@' | b'?' | b'#'))
    {
        return Err(SyncError::InvalidBaseUrl);
    }
    if let Some(rest) = trimmed.strip_prefix("https://") {
        let authority = rest.split('/').next().unwrap_or("");
        if authority.is_empty() || authority.starts_with('.') {
            return Err(SyncError::InvalidBaseUrl);
        }
        return Ok(trimmed.to_owned());
    }
    if let Some(rest) = trimmed.strip_prefix("http://") {
        let authority = rest.split('/').next().unwrap_or("");
        let is_valid_port = |port_str: &str| {
            !port_str.is_empty()
                && port_str.bytes().all(|b| b.is_ascii_digit())
                && port_str.parse::<u16>().is_ok_and(|p| p > 0)
        };
        let is_loopback = authority == "localhost"
            || authority.strip_prefix("localhost:").is_some_and(is_valid_port)
            || authority == "127.0.0.1"
            || authority.strip_prefix("127.0.0.1:").is_some_and(is_valid_port)
            || authority == "[::1]"
            || authority.strip_prefix("[::1]:").is_some_and(is_valid_port);
        if is_loopback {
            return Ok(trimmed.to_owned());
        }
    }
    Err(SyncError::InvalidBaseUrl)
}

const SEGMENTS_BATCH_ENVELOPE_BYTES: usize = br#"{"segments":[],"gaps":[]}"#.len();

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SegmentBatchWire<'a> {
    id: &'a str,
    start_ms: u64,
    end_ms: u64,
    text: &'a str,
    source: &'a str,
    speaker_id: Option<&'a str>,
    #[serde(rename = "final")]
    is_final: bool,
}

impl<'a> From<&'a TranscriptSegment> for SegmentBatchWire<'a> {
    fn from(s: &'a TranscriptSegment) -> Self {
        Self {
            id: &s.id,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            text: &s.text,
            source: s.source.as_str(),
            speaker_id: s.speaker_id.as_deref(),
            is_final: s.is_final,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct GapBatchWire<'a> {
    id: &'a str,
    kind: &'a str,
    source: &'a str,
    start_ms: u64,
    duration_ms: u64,
    reason: &'a str,
}

impl<'a> From<&'a CaptureGap> for GapBatchWire<'a> {
    fn from(g: &'a CaptureGap) -> Self {
        Self {
            id: &g.id,
            kind: g.kind.as_str(),
            source: g.source.as_str(),
            start_ms: g.start_ms,
            duration_ms: g.duration_ms,
            reason: &g.reason,
        }
    }
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct SegmentsBatchWire<'a> {
    segments: Vec<SegmentBatchWire<'a>>,
    gaps: Vec<GapBatchWire<'a>>,
}

impl<'a> SegmentsBatchWire<'a> {
    fn from_slices(segments: &'a [TranscriptSegment], gaps: &'a [CaptureGap]) -> Self {
        Self {
            segments: segments.iter().map(SegmentBatchWire::from).collect(),
            gaps: gaps.iter().map(GapBatchWire::from).collect(),
        }
    }
}

fn serialized_segment_bytes(seg: &TranscriptSegment) -> Result<usize, SyncError> {
    serde_json::to_vec(&SegmentBatchWire::from(seg))
        .map(|v| v.len())
        .map_err(|_| SyncError::InvalidResponse)
}

fn serialized_gap_bytes(gap: &CaptureGap) -> Result<usize, SyncError> {
    serde_json::to_vec(&GapBatchWire::from(gap))
        .map(|v| v.len())
        .map_err(|_| SyncError::InvalidResponse)
}

/// Divide segmentos e lacunas em lotes compatíveis com os limites reais da API (contagem e bytes
/// JSON serializados), preservando a ordem exata de entrada (requisito de monotonicidade INV-02).
/// Rejeita explicitamente (`SyncError::PayloadTooLarge`) qualquer segmento ou lacuna que,
/// sozinho com o envelope JSON, já exceda `MAX_SEGMENTS_BATCH_BYTES`.
pub fn split_segments_and_gaps_into_batches<'a>(
    segments: &'a [TranscriptSegment],
    gaps: &'a [CaptureGap],
) -> Result<Vec<(&'a [TranscriptSegment], &'a [CaptureGap])>, SyncError> {
    let mut batches: Vec<(&'a [TranscriptSegment], &'a [CaptureGap])> = Vec::new();

    let mut seg_start = 0usize;
    while seg_start < segments.len() {
        let mut seg_end = seg_start;
        let mut bytes = SEGMENTS_BATCH_ENVELOPE_BYTES;
        while seg_end < segments.len() && (seg_end - seg_start) < MAX_SEGMENTS_PER_BATCH {
            let item_bytes = serialized_segment_bytes(&segments[seg_end])?;
            if SEGMENTS_BATCH_ENVELOPE_BYTES.saturating_add(item_bytes) > MAX_SEGMENTS_BATCH_BYTES {
                return Err(SyncError::PayloadTooLarge);
            }
            let comma = usize::from(seg_end > seg_start);
            if seg_end > seg_start
                && bytes.saturating_add(comma).saturating_add(item_bytes)
                    > MAX_SEGMENTS_BATCH_BYTES
            {
                break;
            }
            bytes = bytes.saturating_add(comma).saturating_add(item_bytes);
            seg_end += 1;
        }
        batches.push((&segments[seg_start..seg_end], &[]));
        seg_start = seg_end;
    }

    let mut gap_start = 0usize;
    while gap_start < gaps.len() {
        let mut gap_end = gap_start;
        let mut bytes = SEGMENTS_BATCH_ENVELOPE_BYTES;
        while gap_end < gaps.len() && (gap_end - gap_start) < MAX_GAPS_PER_BATCH {
            let item_bytes = serialized_gap_bytes(&gaps[gap_end])?;
            if SEGMENTS_BATCH_ENVELOPE_BYTES.saturating_add(item_bytes) > MAX_SEGMENTS_BATCH_BYTES {
                return Err(SyncError::PayloadTooLarge);
            }
            let comma = usize::from(gap_end > gap_start);
            if gap_end > gap_start
                && bytes.saturating_add(comma).saturating_add(item_bytes)
                    > MAX_SEGMENTS_BATCH_BYTES
            {
                break;
            }
            bytes = bytes.saturating_add(comma).saturating_add(item_bytes);
            gap_end += 1;
        }
        batches.push((&[], &gaps[gap_start..gap_end]));
        gap_start = gap_end;
    }

    Ok(batches)
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceSummary {
    pub id: String,
    pub name: String,
    pub slug: String,
    pub role: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct WorkspaceMemberDto {
    pub user_id: String,
    pub email: String,
    pub name: String,
    pub role: String,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct PautaAccountStatus {
    pub connected: bool,
    pub session_expired: bool,
    pub api_base_url: Option<String>,
    pub user_id: Option<String>,
    pub user_email: Option<String>,
    pub user_name: Option<String>,
    pub active_workspace_id: Option<String>,
    pub active_workspace_name: Option<String>,
    pub active_workspace_role: Option<String>,
    pub pending_sync_count: u64,
    pub last_synced_at: Option<String>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AuthResult {
    pub user_id: String,
    pub user_email: String,
    pub user_name: String,
    pub api_base_url: String,
    pub workspaces: Vec<WorkspaceSummary>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SharingUpdateResult {
    pub visibility: MeetingVisibility,
    pub shared_with_user_ids: Vec<String>,
    pub sync_revision: u64,
}

#[derive(Clone, Debug, Default, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncReport {
    pub connected: bool,
    pub pushed_meetings: u64,
    pub deleted_remote: u64,
    pub pulled_readonly: u64,
    pub purged_revoked: u64,
    pub purged_deleted: u64,
    pub conflicts: u64,
    pub pending_remaining: u64,
}

/// Trecho autorizado devolvido por `POST /v1/search` (Spec 006). Título e timestamp vêm
/// da API, nunca do Codex.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct SearchHit {
    pub meeting_id: String,
    pub meeting_title: String,
    pub meeting_started_at: String,
    pub segment_id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub truncated: bool,
}

/// Par reunião/segmento enviado à revalidação de um turno.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct SearchSourceRef {
    pub meeting_id: String,
    pub segment_id: String,
}

#[derive(Deserialize)]
#[serde(deny_unknown_fields)]
struct SearchApiResponse {
    items: Vec<SearchHit>,
}

#[derive(Serialize)]
struct RegisterRequestBody<'a> {
    name: &'a str,
    email: &'a str,
    password: &'a str,
}

#[derive(Serialize)]
struct LoginRequestBody<'a> {
    email: &'a str,
    password: &'a str,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct RefreshRequestBody<'a> {
    refresh_token: &'a str,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorEnvelope {
    error: ApiErrorBody,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiErrorBody {
    code: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct AuthApiResponse {
    user: ApiUser,
    access_token: String,
    refresh_token: String,
    expires_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct ApiUser {
    id: String,
    email: String,
    name: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RefreshApiResponse {
    access_token: String,
    refresh_token: String,
    expires_at: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeApiResponse {
    user: ApiUser,
    workspaces: Vec<WorkspaceSummary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspacesListResponse {
    workspaces: Vec<WorkspaceSummary>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct WorkspaceCreateResponse {
    workspace: WorkspaceSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MembersListResponse {
    members: Vec<WorkspaceMemberDto>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MemberAddResponse {
    member: WorkspaceMemberDto,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct MeetingsListApiResponse {
    items: Vec<RemoteMeetingSummary>,
    next_cursor: Option<String>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteMeetingSummary {
    id: String,
    workspace_id: String,
    owner_id: String,
    title: String,
    visibility: String,
    stt_provider: String,
    status: String,
    failed_stage: Option<String>,
    started_at: String,
    ended_at: Option<String>,
    duration_ms: u64,
    billable_duration_ms: u64,
    interrupted: bool,
    sync_revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertMeetingApiResponse {
    meeting: RemoteMeetingSummary,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertNoteApiResponse {
    note: RemoteNoteDto,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteNoteDto {
    content: String,
    revision: u64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct UpsertSummaryApiResponse {
    summary: RemoteSummaryDto,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSummaryDto {
    id: String,
    meeting_id: String,
    template_id: String,
    summary: String,
    open_questions: Vec<String>,
    topics: Vec<String>,
    revision: u64,
    created_at: String,
    decisions: Vec<RemoteDecisionDto>,
    action_items: Vec<RemoteActionItemDto>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteDecisionDto {
    id: String,
    text: String,
    segment_ids: Vec<String>,
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteActionItemDto {
    id: String,
    title: String,
    assignee: Option<String>,
    due_date: Option<String>,
    segment_ids: Vec<String>,
    status: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteSegmentDto {
    id: String,
    start_ms: u64,
    end_ms: u64,
    text: String,
    source: String,
    speaker_id: Option<String>,
    #[serde(rename = "final", default = "default_true")]
    final_: bool,
}

fn default_true() -> bool {
    true
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteGapDto {
    id: String,
    kind: String,
    source: String,
    start_ms: u64,
    duration_ms: u64,
    reason: String,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct RemoteMeetingDetailApiResponse {
    meeting: RemoteMeetingSummary,
    segments: Vec<RemoteSegmentDto>,
    gaps: Vec<RemoteGapDto>,
    note: Option<RemoteNoteDto>,
    latest_summary: Option<RemoteSummaryDto>,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct SharingApiResponse {
    visibility: String,
    shared_with_user_ids: Vec<String>,
    sync_revision: u64,
}

/// Identidade da sessão para requisições que carregam o conteúdo de um turno.
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct SearchAccount {
    pub user_id: String,
    pub api_base_url: String,
}

impl SearchAccount {
    fn require_current(
        expected: Option<&Self>,
        actual: &PautaSessionCredentials,
    ) -> Result<(), SyncError> {
        if expected.is_some_and(|account| {
            account.user_id != actual.user_id || account.api_base_url != actual.api_base_url
        }) {
            return Err(SyncError::AccountChanged);
        }
        Ok(())
    }
}

/// Cliente HTTP do Pauta com refresh serializado (single-flight) e opt-in estrito (INV-04).
pub struct SyncClient {
    secrets: Arc<dyn SecretStore>,
    refresh_mutex: Arc<Mutex<()>>,
    session_write_mutex: Mutex<()>,
    logger: Logger,
    agent: ureq::Agent,
}

impl SyncClient {
    pub fn new(secrets: Arc<dyn SecretStore>, logger: Logger) -> Self {
        let config = ureq::Agent::config_builder()
            .http_status_as_error(false)
            .timeout_connect(Some(Duration::from_secs(10)))
            .timeout_global(Some(Duration::from_secs(30)))
            .build();
        Self {
            secrets,
            session_write_mutex: Mutex::new(()),
            refresh_mutex: Arc::new(Mutex::new(())),
            logger,
            agent: ureq::Agent::new_with_config(config),
        }
    }

    fn send_json_string(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
        mut json_body: Option<String>,
    ) -> Result<(u16, String), SyncError> {
        let mut auth_header = bearer.map(|tok| format!("Bearer {tok}"));
        let res = match method {
            "GET" => {
                let mut req = self.agent.get(url);
                if let Some(ref hdr) = auth_header {
                    req = req.header("authorization", hdr.as_str());
                }
                req.call()
            }
            "DELETE" => {
                let mut req = self.agent.delete(url);
                if let Some(ref hdr) = auth_header {
                    req = req.header("authorization", hdr.as_str());
                }
                req.call()
            }
            "POST" => {
                let mut req = self
                    .agent
                    .post(url)
                    .header("content-type", "application/json");
                if let Some(ref hdr) = auth_header {
                    req = req.header("authorization", hdr.as_str());
                }
                match json_body.as_deref() {
                    Some(raw) => req.send(raw),
                    None => req.send_empty(),
                }
            }
            "PUT" => {
                let mut req = self
                    .agent
                    .put(url)
                    .header("content-type", "application/json");
                if let Some(ref hdr) = auth_header {
                    req = req.header("authorization", hdr.as_str());
                }
                match json_body.as_deref() {
                    Some(raw) => req.send(raw),
                    None => req.send_empty(),
                }
            }
            _ => {
                if let Some(ref mut b) = json_body {
                    zero_string(b);
                }
                if let Some(ref mut h) = auth_header {
                    zero_string(h);
                }
                return Err(SyncError::InvalidResponse);
            }
        };

        if let Some(ref mut b) = json_body {
            zero_string(b);
        }
        if let Some(ref mut h) = auth_header {
            zero_string(h);
        }

        let mut response = res.map_err(|_| SyncError::Network)?;
        let status = response.status().as_u16();
        let text = response
            .body_mut()
            .read_to_string()
            .map_err(|_| SyncError::InvalidResponse)?;
        Ok((status, text))
    }

    fn send_raw(
        &self,
        method: &str,
        url: &str,
        bearer: Option<&str>,
        body: Option<&Value>,
    ) -> Result<(u16, String), SyncError> {
        let serialized = match body {
            Some(v) => Some(serde_json::to_string(v).map_err(|_| SyncError::InvalidResponse)?),
            None => None,
        };
        self.send_json_string(method, url, bearer, serialized)
    }

    /// Mapeia erros da API usando apenas código estruturado + mensagens estáticas locais,
    /// nunca exibindo nem persistindo texto arbitrário vindo de um servidor remoto.
    pub(super) fn parse_api_error(status: u16, body: &str) -> SyncError {
        let code = serde_json::from_str::<ApiErrorEnvelope>(body)
            .map(|env| env.error.code)
            .unwrap_or_else(|_| format!("http_{status}"));
        let message = static_api_error_message(status, &code);
        SyncError::Api {
            status,
            code,
            message,
        }
    }

    /// Renova a sessão com serialização single-flight (`Mutex<()>`): se outra thread já
    /// renovou o token enquanto aguardávamos o lock, reutiliza o novo token sem disparar
    /// uma segunda chamada a `/v1/auth/refresh` (R4.1).
    pub fn refresh_session_single_flight(
        &self,
        stale_access_token: &str,
    ) -> Result<PautaSessionCredentials, SyncError> {
        self.refresh_session_for(stale_access_token, None)
    }

    fn session_write(&self) -> std::sync::MutexGuard<'_, ()> {
        self.session_write_mutex
            .lock()
            .unwrap_or_else(|e| e.into_inner())
    }

    fn require_unchanged_session(
        &self,
        original: &PautaSessionCredentials,
    ) -> Result<(), SyncError> {
        if self.secrets.get_pauta_session()?.as_ref() != Some(original) {
            return Err(SyncError::AccountChanged);
        }
        Ok(())
    }

    fn refresh_session_for(
        &self,
        stale_access_token: &str,
        expected: Option<&SearchAccount>,
    ) -> Result<PautaSessionCredentials, SyncError> {
        let _guard = self.refresh_mutex.lock().unwrap_or_else(|e| e.into_inner());
        let current = self
            .secrets
            .get_pauta_session()?
            .ok_or(SyncError::SessionExpired)?;
        SearchAccount::require_current(expected, &current)?;
        if current.access_token != stale_access_token
            && current.expires_at_ms > now_ms().saturating_add(REFRESH_SKEW_MS)
        {
            return Ok(current);
        }

        let url = format!("{}/v1/auth/refresh", current.api_base_url);
        let payload = serde_json::to_string(&RefreshRequestBody {
            refresh_token: &current.refresh_token,
        })
        .map_err(|_| SyncError::InvalidResponse)?;
        let (status, mut text) = self.send_json_string("POST", &url, None, Some(payload))?;
        self.logger.info(
            "sync.auth_refresh",
            &[("status", LogValue::from(status as u64))],
        );

        if status == 401 {
            zero_string(&mut text);
            let _write = self.session_write();
            self.require_unchanged_session(&current)?;
            let _ = self.secrets.delete_pauta_session();
            return Err(SyncError::SessionExpired);
        }
        if !(200..300).contains(&status) {
            let err = Self::parse_api_error(status, &text);
            zero_string(&mut text);
            return Err(err);
        }

        let parsed_res = serde_json::from_str::<RefreshApiResponse>(&text);
        zero_string(&mut text);
        let parsed = parsed_res.map_err(|_| SyncError::InvalidResponse)?;
        let expires_at_ms = parse_iso8601_utc_ms(&parsed.expires_at)
            .unwrap_or_else(|| now_ms().saturating_add(15 * 60 * 1000));
        let updated = PautaSessionCredentials {
            api_base_url: current.api_base_url.clone(),
            access_token: parsed.access_token,
            refresh_token: parsed.refresh_token,
            expires_at_ms,
            user_id: current.user_id.clone(),
            user_email: current.user_email.clone(),
            user_name: current.user_name.clone(),
        };
        let _write = self.session_write();
        self.require_unchanged_session(&current)?;
        self.secrets.set_pauta_session(&updated)?;
        Ok(updated)
    }

    fn authed_request(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
    ) -> Result<(u16, String, PautaSessionCredentials), SyncError> {
        self.authed_request_for(method, path, body, None)
    }

    pub(super) fn authed_request_for(
        &self,
        method: &str,
        path: &str,
        body: Option<&Value>,
        expected: Option<&SearchAccount>,
    ) -> Result<(u16, String, PautaSessionCredentials), SyncError> {
        let mut creds = self
            .secrets
            .get_pauta_session()?
            .ok_or(SyncError::NotConnected)?;
        SearchAccount::require_current(expected, &creds)?;
        if creds.expires_at_ms <= now_ms().saturating_add(REFRESH_SKEW_MS) {
            creds = self.refresh_session_for(&creds.access_token, expected)?;
        }

        let url = format!("{}{path}", creds.api_base_url);
        let (status, text) = self.send_raw(method, &url, Some(&creds.access_token), body)?;
        if status == 401 {
            let refreshed = self.refresh_session_for(&creds.access_token, expected)?;
            let retry_url = format!("{}{path}", refreshed.api_base_url);
            let (retry_status, retry_text) =
                self.send_raw(method, &retry_url, Some(&refreshed.access_token), body)?;
            if retry_status == 401 {
                let _write = self.session_write();
                self.require_unchanged_session(&refreshed)?;
                let _ = self.secrets.delete_pauta_session();
                return Err(SyncError::SessionExpired);
            }
            return Ok((retry_status, retry_text, refreshed));
        }
        Ok((status, text, creds))
    }

    pub fn register(
        &self,
        api_base_url: &str,
        name: &str,
        email: &str,
        password: &str,
    ) -> Result<AuthResult, SyncError> {
        let base = validate_api_base_url(api_base_url)?;
        let url = format!("{base}/v1/auth/register");
        let payload = serde_json::to_string(&RegisterRequestBody {
            name: name.trim(),
            email: email.trim(),
            password,
        })
        .map_err(|_| SyncError::InvalidResponse)?;
        let (status, mut text) = self.send_json_string("POST", &url, None, Some(payload))?;
        self.logger.info(
            "sync.auth_register",
            &[("status", LogValue::from(status as u64))],
        );
        if !(200..300).contains(&status) {
            let err = Self::parse_api_error(status, &text);
            zero_string(&mut text);
            return Err(err);
        }
        let res = self.persist_auth_response(&base, &text);
        zero_string(&mut text);
        res
    }

    pub fn login(
        &self,
        api_base_url: &str,
        email: &str,
        password: &str,
    ) -> Result<AuthResult, SyncError> {
        let base = validate_api_base_url(api_base_url)?;
        let url = format!("{base}/v1/auth/login");
        let payload = serde_json::to_string(&LoginRequestBody {
            email: email.trim(),
            password,
        })
        .map_err(|_| SyncError::InvalidResponse)?;
        let (status, mut text) = self.send_json_string("POST", &url, None, Some(payload))?;
        self.logger.info(
            "sync.auth_login",
            &[("status", LogValue::from(status as u64))],
        );
        if !(200..300).contains(&status) {
            let err = Self::parse_api_error(status, &text);
            zero_string(&mut text);
            return Err(err);
        }
        let res = self.persist_auth_response(&base, &text);
        zero_string(&mut text);
        res
    }

    fn persist_auth_response(&self, base_url: &str, text: &str) -> Result<AuthResult, SyncError> {
        let parsed: AuthApiResponse =
            serde_json::from_str(text).map_err(|_| SyncError::InvalidResponse)?;
        let expires_at_ms = parse_iso8601_utc_ms(&parsed.expires_at)
            .unwrap_or_else(|| now_ms().saturating_add(15 * 60 * 1000));
        let creds = PautaSessionCredentials {
            api_base_url: base_url.to_owned(),
            access_token: parsed.access_token,
            refresh_token: parsed.refresh_token,
            expires_at_ms,
            user_id: parsed.user.id.clone(),
            user_email: parsed.user.email.clone(),
            user_name: parsed.user.name.clone(),
        };
        {
            let _write = self.session_write();
            self.secrets.set_pauta_session(&creds)?;
        }
        let workspaces = self.list_workspaces().unwrap_or_default();
        Ok(AuthResult {
            user_id: parsed.user.id,
            user_email: parsed.user.email,
            user_name: parsed.user.name,
            api_base_url: base_url.to_owned(),
            workspaces,
        })
    }

    pub fn logout(&self) -> Result<(), SyncError> {
        let removed = {
            let _write = self.session_write();
            let credentials = self.secrets.get_pauta_session()?;
            self.secrets.delete_pauta_session()?;
            credentials
        };
        if let Some(creds) = removed {
            let url = format!("{}/v1/auth/logout", creds.api_base_url);
            let _ = self.send_raw("POST", &url, Some(&creds.access_token), None);
        }
        self.logger.info("sync.auth_logout", &[]);
        Ok(())
    }

    pub fn list_workspaces(&self) -> Result<Vec<WorkspaceSummary>, SyncError> {
        let (status, text, _) = self.authed_request("GET", "/v1/workspaces", None)?;
        if !(200..300).contains(&status) {
            return Err(Self::parse_api_error(status, &text));
        }
        let parsed: WorkspacesListResponse =
            serde_json::from_str(&text).map_err(|_| SyncError::InvalidResponse)?;
        Ok(parsed.workspaces)
    }

    pub fn create_workspace(&self, name: &str, slug: &str) -> Result<WorkspaceSummary, SyncError> {
        let payload = json!({ "name": name.trim(), "slug": slug.trim().to_lowercase() });
        let (status, text, _) = self.authed_request("POST", "/v1/workspaces", Some(&payload))?;
        if !(200..300).contains(&status) {
            return Err(Self::parse_api_error(status, &text));
        }
        let parsed: WorkspaceCreateResponse =
            serde_json::from_str(&text).map_err(|_| SyncError::InvalidResponse)?;
        Ok(parsed.workspace)
    }

    pub fn list_workspace_members(
        &self,
        workspace_id: &str,
    ) -> Result<Vec<WorkspaceMemberDto>, SyncError> {
        let path = format!("/v1/workspaces/{workspace_id}/members");
        let (status, text, _) = self.authed_request("GET", &path, None)?;
        if !(200..300).contains(&status) {
            return Err(Self::parse_api_error(status, &text));
        }
        let parsed: MembersListResponse =
            serde_json::from_str(&text).map_err(|_| SyncError::InvalidResponse)?;
        Ok(parsed.members)
    }

    pub fn add_workspace_member(
        &self,
        workspace_id: &str,
        email: &str,
        role: &str,
    ) -> Result<WorkspaceMemberDto, SyncError> {
        let path = format!("/v1/workspaces/{workspace_id}/members");
        let payload = json!({ "email": email.trim(), "role": role });
        let (status, text, _) = self.authed_request("POST", &path, Some(&payload))?;
        if !(200..300).contains(&status) {
            return Err(Self::parse_api_error(status, &text));
        }
        let parsed: MemberAddResponse =
            serde_json::from_str(&text).map_err(|_| SyncError::InvalidResponse)?;
        Ok(parsed.member)
    }

    pub fn update_meeting_sharing(
        &self,
        storage: &Mutex<Storage>,
        meeting_id: &str,
        visibility: MeetingVisibility,
        shared_with_user_ids: &[String],
    ) -> Result<SharingUpdateResult, SyncError> {
        let meeting = {
            let s = storage.lock().unwrap_or_else(|e| e.into_inner());
            s.meeting(meeting_id)?.ok_or(StorageError::NotFound)?
        };
        if meeting.remote_readonly {
            return Err(StorageError::ReadOnly.into());
        }
        let mut payload = json!({
            "visibility": visibility.as_str(),
            "sharedWithUserIds": shared_with_user_ids,
        });
        if meeting.sync_revision > 0 {
            payload["baseRevision"] = json!(meeting.sync_revision);
        }
        let path = format!("/v1/meetings/{meeting_id}/sharing");
        let (status, text, creds) = self.authed_request("PUT", &path, Some(&payload))?;
        if status == 410 {
            let mut s = storage.lock().unwrap_or_else(|e| e.into_inner());
            let _ = s.delete_meeting(meeting_id);
            return Err(Self::parse_api_error(status, &text));
        }
        if !(200..300).contains(&status) {
            return Err(Self::parse_api_error(status, &text));
        }
        let parsed: SharingApiResponse =
            serde_json::from_str(&text).map_err(|_| SyncError::InvalidResponse)?;
        let vis = MeetingVisibility::parse(&parsed.visibility).unwrap_or(visibility);
        if let Some(ws_id) = meeting.workspace_id.as_deref() {
            let mut s = storage.lock().unwrap_or_else(|e| e.into_inner());
            s.mark_meeting_synced(
                meeting_id,
                ws_id,
                meeting.owner_id.as_deref().unwrap_or(&creds.user_id),
                vis,
                parsed.sync_revision,
            )?;
        }
        Ok(SharingUpdateResult {
            visibility: vis,
            shared_with_user_ids: parsed.shared_with_user_ids,
            sync_revision: parsed.sync_revision,
        })
    }

    /// `POST /v1/search` (Spec 006): busca textual numa reunião do workspace ativo.
    /// A pergunta segue só no corpo; nem ela nem os trechos entram em logs.
    pub fn search_meeting(
        &self,
        account: &SearchAccount,
        workspace_id: &str,
        meeting_id: &str,
        query: &str,
    ) -> Result<Vec<SearchHit>, SyncError> {
        self.search(account, workspace_id, Some(&[meeting_id.to_owned()]), query)
    }

    /// `POST /v1/search` (Spec 006 — Fatia 2): `meeting_ids == None` é a busca global no
    /// workspace; `Some` é uma seleção explícita, enviada inteira no corpo.
    pub fn search(
        &self,
        account: &SearchAccount,
        workspace_id: &str,
        meeting_ids: Option<&[String]>,
        query: &str,
    ) -> Result<Vec<SearchHit>, SyncError> {
        let payload = match meeting_ids {
            Some(ids) => json!({
                "workspaceId": workspace_id,
                "meetingIds": ids,
                "query": query,
            }),
            None => json!({ "workspaceId": workspace_id, "query": query }),
        };
        let (status, mut text, _) =
            self.authed_request_for("POST", "/v1/search", Some(&payload), Some(account))?;
        self.logger
            .info("sync.search", &[("status", LogValue::from(status as u64))]);
        if !(200..300).contains(&status) {
            let err = Self::parse_api_error(status, &text);
            zero_string(&mut text);
            return Err(err);
        }
        let parsed = serde_json::from_str::<SearchApiResponse>(&text);
        zero_string(&mut text);
        Ok(parsed.map_err(|_| SyncError::InvalidResponse)?.items)
    }

    /// `POST /v1/search/revalidate`: `Ok` só quando a API confirma (`204`) todas as fontes.
    pub fn revalidate_sources(
        &self,
        account: &SearchAccount,
        workspace_id: &str,
        sources: &[SearchSourceRef],
    ) -> Result<(), SyncError> {
        let payload = json!({ "workspaceId": workspace_id, "sources": sources });
        let (status, mut text, _) = self.authed_request_for(
            "POST",
            "/v1/search/revalidate",
            Some(&payload),
            Some(account),
        )?;
        self.logger.info(
            "sync.search_revalidate",
            &[("status", LogValue::from(status as u64))],
        );
        let result = if status == 204 {
            Ok(())
        } else if (200..300).contains(&status) {
            Err(SyncError::InvalidResponse)
        } else {
            Err(Self::parse_api_error(status, &text))
        };
        zero_string(&mut text);
        result
    }

    /// Carrega o detalhe autorizado para a navegação da busca, sem gravá-lo no SQLite.
    pub fn get_search_source(
        &self,
        account: &SearchAccount,
        workspace_id: &str,
        source: &SearchSourceRef,
    ) -> Result<MeetingDetailDto, SyncError> {
        if source.meeting_id.is_empty()
            || source.meeting_id.len() > 128
            || !source.meeting_id.bytes().all(|byte| {
                byte.is_ascii_alphanumeric() || matches!(byte, b'.' | b'_' | b'-')
            })
            || matches!(source.meeting_id.as_str(), "." | "..")
        {
            return Err(SyncError::InvalidResponse);
        }
        let path = format!("/v1/meetings/{}", source.meeting_id);
        let (status, mut text, _) = self.authed_request_for("GET", &path, None, Some(account))?;
        if status != 200 {
            let error = Self::parse_api_error(status, &text);
            zero_string(&mut text);
            return Err(error);
        }
        let remote = serde_json::from_str::<RemoteMeetingDetailApiResponse>(&text);
        zero_string(&mut text);
        let snapshot = convert_remote_detail(remote.map_err(|_| SyncError::InvalidResponse)?)
            .ok_or(SyncError::InvalidResponse)?;
        if snapshot.id != source.meeting_id
            || snapshot.workspace_id != workspace_id
            || !snapshot
                .segments
                .iter()
                .any(|segment| segment.id == source.segment_id && segment.is_final)
        {
            return Err(SyncError::Api {
                status: 404,
                code: "not_found".into(),
                message: static_api_error_message(404, "not_found"),
            });
        }
        self.revalidate_sources(account, workspace_id, std::slice::from_ref(source))?;
        Ok(MeetingDetailDto {
            meeting: MeetingDto {
                id: snapshot.id,
                title: snapshot.title,
                status: snapshot.status,
                failed_stage: snapshot.failed_stage,
                mode: TranscriptionMode::Live,
                stt_provider: snapshot.stt_provider,
                billable_duration_ms: snapshot.billable_duration_ms,
                started_at: iso8601_utc(snapshot.started_at_ms),
                ended_at: snapshot.ended_at_ms.map(iso8601_utc),
                duration_ms: snapshot.duration_ms,
                interrupted: snapshot.interrupted,
                gap_count: snapshot.gaps.len() as u64,
                segment_count: snapshot.segments.len() as u64,
                workspace_id: Some(snapshot.workspace_id),
                visibility: snapshot.visibility,
                owner_id: Some(snapshot.owner_id),
                sync_revision: snapshot.sync_revision,
                synced_at: None,
                remote_readonly: true,
                sync_conflict: None,
            },
            segments: snapshot.segments,
            gaps: snapshot.gaps,
            notes: snapshot.note.map(|(content, _)| content).unwrap_or_default(),
            latest_summary: snapshot.latest_summary.map(|(summary, _)| summary),
        })
    }

    /// Executa um ciclo completo de sincronização opt-in (INV-04) SEM segurar o mutex do SQLite
    /// durante chamadas HTTP (evitando travar gravações locais ativas):
    /// - Sem sessão ou sem workspace ativo: retorna imediatamente com ZERO chamadas de rede.
    /// - Drena `sync_queue` em ordem FIFO por `meeting_id` (trata `410` e `409`).
    /// - Reconcilia listagem remota completa (`next_cursor == None`), baixa cópias `remote_readonly`
    ///   de outros membros e só purga cópias revogadas após confirmar leitura de todas as páginas.
    pub fn sync_now(
        &self,
        storage: &Mutex<Storage>,
        active_workspace_id: Option<&str>,
    ) -> Result<SyncReport, SyncError> {
        let Some(ws_id) = active_workspace_id.filter(|s| !s.trim().is_empty()) else {
            let pending = storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .count_sync_queue()?;
            return Ok(SyncReport {
                connected: false,
                pending_remaining: pending,
                ..SyncReport::default()
            });
        };
        if self.secrets.get_pauta_session()?.is_none() {
            let pending = storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .count_sync_queue()?;
            return Ok(SyncReport {
                connected: false,
                pending_remaining: pending,
                ..SyncReport::default()
            });
        }

        let mut report = SyncReport {
            connected: true,
            ..SyncReport::default()
        };

        // 1. Confirma membership ativa e papel atual no workspace (sem lock no SQLite).
        let (me_status, me_text, _) = self.authed_request("GET", "/v1/auth/me", None)?;
        if !(200..300).contains(&me_status) {
            return Err(Self::parse_api_error(me_status, &me_text));
        }
        let me: MeApiResponse =
            serde_json::from_str(&me_text).map_err(|_| SyncError::InvalidResponse)?;
        let Some(active_ws) = me.workspaces.iter().find(|w| w.id == ws_id) else {
            // Ex-membro: purga imediatamente todas as cópias remote_readonly deste workspace.
            let purged = storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .purge_revoked_remote_readonly(None, &HashSet::new())?;
            self.logger.info(
                "sync.workspace_revoked",
                &[("purged_readonly", LogValue::from(purged.len()))],
            );
            return Err(SyncError::WorkspaceAccessRevoked);
        };

        // 2. Enfileira histórico local próprio ainda não sincronizado e lê fila FIFO.
        let queue = {
            let mut s = storage.lock().unwrap_or_else(|e| e.into_inner());
            if active_ws.role != "viewer" {
                for id in s.list_unsynced_local_meeting_ids()? {
                    s.enqueue_sync_upsert(&id)?;
                }
            }
            s.list_sync_queue()?
        };

        // 3. Drena sync_queue em ordem estritamente FIFO por meeting_id.
        let mut blocked_meetings: HashSet<String> = HashSet::new();

        for item in queue {
            if blocked_meetings.contains(&item.meeting_id) {
                continue;
            }
            match item.operation {
                SyncOperation::DeleteMeeting => {
                    let path = format!("/v1/meetings/{}", item.meeting_id);
                    match self.authed_request("DELETE", &path, None) {
                        Ok((status, _text, _)) if status == 204 || status == 404 => {
                            storage
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .complete_sync_queue_item(item.id)?;
                            report.deleted_remote += 1;
                        }
                        Ok((status, text, _)) => {
                            let err = Self::parse_api_error(status, &text);
                            storage
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .record_sync_queue_failure(item.id, err.code())?;
                            blocked_meetings.insert(item.meeting_id.clone());
                        }
                        Err(SyncError::SessionExpired) => return Err(SyncError::SessionExpired),
                        Err(err) => {
                            storage
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .record_sync_queue_failure(item.id, err.code())?;
                            blocked_meetings.insert(item.meeting_id.clone());
                        }
                    }
                }
                SyncOperation::UpsertMeeting => {
                    if active_ws.role == "viewer" {
                        storage
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .record_sync_queue_failure(item.id, "forbidden")?;
                        blocked_meetings.insert(item.meeting_id.clone());
                        continue;
                    }
                    let detail = {
                        let s = storage.lock().unwrap_or_else(|e| e.into_inner());
                        s.meeting_detail(&item.meeting_id)?
                    };
                    let Some(detail) = detail else {
                        storage
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .complete_sync_queue_item(item.id)?;
                        continue;
                    };
                    if detail.meeting.remote_readonly {
                        storage
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .complete_sync_queue_item(item.id)?;
                        continue;
                    }
                    if detail
                        .meeting
                        .workspace_id
                        .as_deref()
                        .is_some_and(|w| w != ws_id)
                    {
                        // Pertence a outro workspace; não envia para o workspace ativo.
                        continue;
                    }

                    match self.push_meeting_detail(storage, ws_id, &me.user.id, &detail) {
                        Ok(PushOutcome::Synced) => {
                            storage
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .complete_sync_queue_item(item.id)?;
                            report.pushed_meetings += 1;
                        }
                        Ok(PushOutcome::DeletedRemote) => {
                            // 410 Gone (meeting_deleted): descarta da fila e remove cópia local obsoleta (R4.2).
                            let mut s = storage.lock().unwrap_or_else(|e| e.into_inner());
                            s.complete_sync_queue_item(item.id)?;
                            let _ = s.delete_meeting(&item.meeting_id);
                            report.purged_deleted += 1;
                        }
                        Ok(PushOutcome::Conflict(msg)) => {
                            // 409 Conflict (stale_revision): registra conflito sem sobrescrever silenciosamente (R4.2).
                            let mut s = storage.lock().unwrap_or_else(|e| e.into_inner());
                            s.set_meeting_sync_conflict(&item.meeting_id, Some(msg))?;
                            s.record_sync_queue_failure(item.id, "stale_revision")?;
                            blocked_meetings.insert(item.meeting_id.clone());
                            report.conflicts += 1;
                        }
                        Err(SyncError::SessionExpired) => return Err(SyncError::SessionExpired),
                        Err(err) => {
                            storage
                                .lock()
                                .unwrap_or_else(|e| e.into_inner())
                                .record_sync_queue_failure(item.id, err.code())?;
                            blocked_meetings.insert(item.meeting_id.clone());
                        }
                    }
                }
            }
        }

        // 4. Reconciliação remota: pagina GET /v1/meetings até next_cursor == None, baixa cópias
        //    remote_readonly e só executa purga de revogadas se todas as páginas foram lidas.
        let mut active_remote_ids: HashSet<String> = HashSet::new();
        let mut seen_cursors: HashSet<String> = HashSet::new();
        let mut cursor: Option<String> = None;
        let mut reached_end = false;

        for _page in 0..MAX_RECONCILE_PAGES {
            let path = match &cursor {
                Some(c) => format!("/v1/meetings?workspaceId={ws_id}&limit=50&cursor={c}"),
                None => format!("/v1/meetings?workspaceId={ws_id}&limit=50"),
            };
            let (status, text, _) = self.authed_request("GET", &path, None)?;
            if status == 404 {
                storage
                    .lock()
                    .unwrap_or_else(|e| e.into_inner())
                    .purge_revoked_remote_readonly(None, &HashSet::new())?;
                return Err(SyncError::WorkspaceAccessRevoked);
            }
            if !(200..300).contains(&status) {
                return Err(Self::parse_api_error(status, &text));
            }
            let page: MeetingsListApiResponse =
                serde_json::from_str(&text).map_err(|_| SyncError::InvalidResponse)?;
            for item in &page.items {
                active_remote_ids.insert(item.id.clone());
                if item.owner_id != me.user.id {
                    let detail_path = format!("/v1/meetings/{}", item.id);
                    let (d_status, d_text, _) = self.authed_request("GET", &detail_path, None)?;
                    if d_status == 404 || d_status == 410 {
                        active_remote_ids.remove(&item.id);
                        continue;
                    }
                    if !(200..300).contains(&d_status) {
                        continue;
                    }
                    if let Ok(remote_detail) =
                        serde_json::from_str::<RemoteMeetingDetailApiResponse>(&d_text)
                        && let Some(snap) = convert_remote_detail(remote_detail)
                    {
                        storage
                            .lock()
                            .unwrap_or_else(|e| e.into_inner())
                            .upsert_remote_readonly_meeting(&snap)?;
                        report.pulled_readonly += 1;
                    }
                }
            }
            match page.next_cursor {
                Some(next) if next.trim().is_empty() => {
                    // Cursor vazio em vez de None indica resposta incompleta/malformada;
                    // não purga cópias em listagem incompleta.
                    break;
                }
                Some(next) => {
                    if !seen_cursors.insert(next.clone()) {
                        // Proteção contra cursor cíclico; não purga cópias em listagem incompleta.
                        break;
                    }
                    cursor = Some(next);
                }
                None => {
                    reached_end = true;
                    break;
                }
            }
        }

        if reached_end {
            let purged = storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .purge_revoked_remote_readonly(Some(ws_id), &active_remote_ids)?;
            report.purged_revoked += purged.len() as u64;
        }
        report.pending_remaining = storage
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .count_sync_queue()?;

        self.logger.info(
            "sync.completed",
            &[
                ("pushed", LogValue::from(report.pushed_meetings)),
                ("deleted", LogValue::from(report.deleted_remote)),
                ("pulled_readonly", LogValue::from(report.pulled_readonly)),
                ("purged_revoked", LogValue::from(report.purged_revoked)),
                ("purged_deleted", LogValue::from(report.purged_deleted)),
                ("conflicts", LogValue::from(report.conflicts)),
                ("pending", LogValue::from(report.pending_remaining)),
                ("reconciled_full", LogValue::Bool(reached_end)),
            ],
        );

        Ok(report)
    }

    fn push_meeting_detail(
        &self,
        storage: &Mutex<Storage>,
        workspace_id: &str,
        owner_id: &str,
        detail: &crate::storage::MeetingDetail,
    ) -> Result<PushOutcome, SyncError> {
        // Valida os lotes antes de qualquer chamada HTTP para evitar envio parcial ou > 256 KiB.
        let segment_batches = split_segments_and_gaps_into_batches(&detail.segments, &detail.gaps)?;

        let m = &detail.meeting;
        let title = if m.title.trim().is_empty() {
            "Reunião sem título"
        } else {
            m.title.trim()
        };
        let mut meeting_body = json!({
            "workspaceId": workspace_id,
            "title": title,
            "type": "general",
            "visibility": m.visibility.as_str(),
            "sttProvider": m.stt_provider.as_str(),
            "status": m.status.as_str(),
            "failedStage": m.failed_stage.map(|s| s.as_str()),
            "startedAt": iso8601_utc(m.started_at_ms),
            "endedAt": m.ended_at_ms.map(iso8601_utc),
            "durationMs": m.duration_ms,
            "billableDurationMs": m.billable_duration_ms,
            "gapCount": m.gap_count,
            "interrupted": m.interrupted,
        });
        if m.sync_revision > 0 {
            meeting_body["baseRevision"] = json!(m.sync_revision);
        }

        let (m_status, m_text, _) = self.authed_request(
            "PUT",
            &format!("/v1/meetings/{}", m.id),
            Some(&meeting_body),
        )?;
        if m_status == 410 {
            return Ok(PushOutcome::DeletedRemote);
        }
        if m_status == 409 {
            return Ok(PushOutcome::Conflict(
                "Existe uma revisão mais recente no servidor para esta reunião.",
            ));
        }
        if !(200..300).contains(&m_status) {
            return Err(Self::parse_api_error(m_status, &m_text));
        }
        let m_resp: UpsertMeetingApiResponse =
            serde_json::from_str(&m_text).map_err(|_| SyncError::InvalidResponse)?;
        let synced_vis =
            MeetingVisibility::parse(&m_resp.meeting.visibility).unwrap_or(m.visibility);
        storage
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .mark_meeting_synced(
                &m.id,
                workspace_id,
                owner_id,
                synced_vis,
                m_resp.meeting.sync_revision,
            )?;

        // Segmentos e lacunas em lotes limitados por contagem e bytes (aditivo/idempotente por ID).
        for (seg_batch, gap_batch) in segment_batches {
            let segs_body =
                serde_json::to_value(SegmentsBatchWire::from_slices(seg_batch, gap_batch))
                    .map_err(|_| SyncError::InvalidResponse)?;
            let (s_status, s_text, _) = self.authed_request(
                "PUT",
                &format!("/v1/meetings/{}/segments", m.id),
                Some(&segs_body),
            )?;
            if s_status == 410 {
                return Ok(PushOutcome::DeletedRemote);
            }
            if !(200..300).contains(&s_status) {
                return Err(Self::parse_api_error(s_status, &s_text));
            }
        }

        // Notas manuais (revisão otimista).
        let note_rev = storage
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .get_note_sync_revision(&m.id)?;
        if !detail.notes.is_empty() || note_rev > 0 {
            let mut notes_body = json!({ "content": detail.notes });
            if note_rev > 0 {
                notes_body["baseRevision"] = json!(note_rev);
            }
            let (n_status, n_text, _) = self.authed_request(
                "PUT",
                &format!("/v1/meetings/{}/notes", m.id),
                Some(&notes_body),
            )?;
            if n_status == 410 {
                return Ok(PushOutcome::DeletedRemote);
            }
            if n_status == 409 {
                return Ok(PushOutcome::Conflict(
                    "Existe uma revisão mais recente das anotações no servidor.",
                ));
            }
            if !(200..300).contains(&n_status) {
                return Err(Self::parse_api_error(n_status, &n_text));
            }
            let n_resp: UpsertNoteApiResponse =
                serde_json::from_str(&n_text).map_err(|_| SyncError::InvalidResponse)?;
            storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .mark_note_synced(&m.id, n_resp.note.revision)?;
        }

        // Resumo mais recente (idempotente por summaryVersionId + revisão otimista).
        if let Some(summary) = &detail.latest_summary {
            let sum_rev = storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .get_summary_sync_revision(&summary.id)?;
            let mut sum_body = json!({
                "summaryVersionId": summary.id,
                "templateId": summary.template_id,
                "summary": summary.summary,
                "decisions": summary.decisions.iter().map(|d| json!({
                    "id": d.id,
                    "text": d.text,
                    "segmentIds": d.segment_ids,
                    "status": d.status.as_str(),
                })).collect::<Vec<_>>(),
                "actionItems": summary.action_items.iter().map(|a| json!({
                    "id": a.id,
                    "title": a.title,
                    "assignee": a.assignee,
                    "dueDate": a.due_date,
                    "segmentIds": a.segment_ids,
                    "status": a.status.as_str(),
                })).collect::<Vec<_>>(),
                "openQuestions": summary.open_questions,
                "topics": summary.topics,
            });
            if sum_rev > 0 {
                sum_body["baseRevision"] = json!(sum_rev);
            }
            let (r_status, r_text, _) = self.authed_request(
                "PUT",
                &format!("/v1/meetings/{}/summary", m.id),
                Some(&sum_body),
            )?;
            if r_status == 410 {
                return Ok(PushOutcome::DeletedRemote);
            }
            if r_status == 409 {
                return Ok(PushOutcome::Conflict(
                    "Existe uma revisão mais recente do resumo no servidor.",
                ));
            }
            if !(200..300).contains(&r_status) {
                return Err(Self::parse_api_error(r_status, &r_text));
            }
            let r_resp: UpsertSummaryApiResponse =
                serde_json::from_str(&r_text).map_err(|_| SyncError::InvalidResponse)?;
            storage
                .lock()
                .unwrap_or_else(|e| e.into_inner())
                .mark_summary_synced(&summary.id, r_resp.summary.revision)?;
        }

        Ok(PushOutcome::Synced)
    }
}

enum PushOutcome {
    Synced,
    DeletedRemote,
    Conflict(&'static str),
}

fn convert_remote_detail(remote: RemoteMeetingDetailApiResponse) -> Option<RemoteMeetingSnapshot> {
    let m = remote.meeting;
    let visibility = MeetingVisibility::parse(&m.visibility)?;
    let stt_provider = SttProvider::parse(&m.stt_provider).unwrap_or(SttProvider::LocalWhisper);
    let status = MeetingStatus::parse(&m.status)?;
    let failed_stage = match m.failed_stage.as_deref() {
        Some(s) => Some(FailureStage::parse(s)?),
        None => None,
    };
    let started_at_ms = parse_iso8601_utc_ms(&m.started_at)?;
    let ended_at_ms = m.ended_at.as_deref().and_then(parse_iso8601_utc_ms);

    let mut segments = Vec::with_capacity(remote.segments.len());
    for s in remote.segments {
        let source = AudioSource::parse(&s.source)?;
        segments.push(TranscriptSegment {
            id: s.id,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            text: s.text,
            source,
            is_final: s.final_,
            speaker_id: s.speaker_id,
        });
    }

    let mut gaps = Vec::with_capacity(remote.gaps.len());
    for g in remote.gaps {
        let kind = CaptureGapKind::parse(&g.kind)?;
        let source = AudioSource::parse(&g.source)?;
        gaps.push(CaptureGap {
            id: g.id,
            kind,
            source,
            start_ms: g.start_ms,
            duration_ms: g.duration_ms,
            reason: g.reason,
        });
    }

    let note = remote.note.map(|n| (n.content, n.revision));
    let latest_summary = remote.latest_summary.map(|s| {
        let rev = s.revision;
        let decisions = s
            .decisions
            .into_iter()
            .map(|d| SummaryDecision {
                id: d.id,
                text: d.text,
                segment_ids: d.segment_ids,
                status: ActionItemStatus::parse(&d.status)
                    .unwrap_or(ActionItemStatus::PendingReview),
            })
            .collect();
        let action_items = s
            .action_items
            .into_iter()
            .map(|a| SummaryActionItem {
                id: a.id,
                title: a.title,
                assignee: a.assignee,
                due_date: a.due_date,
                segment_ids: a.segment_ids,
                status: ActionItemStatus::parse(&a.status).unwrap_or(ActionItemStatus::PendingReview),
            })
            .collect();
        (
            SummaryVersion {
                id: s.id,
                meeting_id: s.meeting_id,
                template_id: s.template_id,
                summary: s.summary,
                decisions,
                action_items,
                open_questions: s.open_questions,
                topics: s.topics,
                created_at: s.created_at,
            },
            rev,
        )
    });

    Some(RemoteMeetingSnapshot {
        id: m.id,
        workspace_id: m.workspace_id,
        owner_id: m.owner_id,
        title: m.title,
        visibility,
        stt_provider,
        status,
        failed_stage,
        started_at_ms,
        ended_at_ms,
        duration_ms: m.duration_ms,
        billable_duration_ms: m.billable_duration_ms,
        interrupted: m.interrupted,
        sync_revision: m.sync_revision,
        segments,
        gaps,
        note,
        latest_summary,
    })
}
