//! Runtime Tauri (Windows): estado do app, comandos IPC tipados para a UI e eventos
//! em tempo real.
//!
//! Eventos emitidos:
//! - `meeting://status` (`MeetingDto`): toda mudança de status da reunião;
//! - `capture://gap` (`{ meetingId, gap }`): lacuna registrada (INV-03);
//! - `capture://level` (`{ source, level }`): nível dos dois canais (~10/s);
//! - `transcript://segments` (`{ meetingId, segments }`): segmentos finais;
//! - `model://progress` (`DownloadProgress`) e `model://status` (`ModelInfo`).
//!
//! A janela `pill` (sempre no topo) aparece ao gravar ou pausar e some fora disso.

use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::{Arc, Mutex, MutexGuard};
use std::time::Duration;

use serde::Serialize;
use tauri::{AppHandle, Emitter, Manager, State};

use crate::ai::chat::{
    ChatEnvironment, ChatError, ChatScope, MeetingAnswer, answer_meeting_question,
    answer_meetings_question, revalidate_meeting_citation as confirm_citation,
    search_workspace_excerpts,
};
use crate::ai::codex::{CodexError, CodexRunnerConfig, run_codex_summary, run_codex_turn_while};
use crate::ai::oauth::{
    CodexSessionGate, OAuthError, build_siwc_authorize_url, compute_s256_challenge,
    exchange_code_for_tokens, generate_pkce_verifier, parse_oauth_callback, refresh_codex_token,
};
use crate::ai::{
    ActionItemStatus, CodexStatus, SummaryTemplate, SummaryVersion, build_summary_prompt,
};
use crate::capture::level::SignalLevel;
use crate::capture::temp;
use crate::capture::windows_wasapi::{self, AudioDevice, WasapiBackend};
use crate::capture::{AudioSource, CaptureGap};
use crate::logging::{LogValue, Logger};
use crate::secrets::{SecretError, SecretStore, WindowsCredentialStore};
use crate::session::{RecordingSession, SessionConfig, SessionError, SessionObserver};
use crate::state::{FailureStage, MeetingEvent, MeetingStatus, TranscriptionMode};
use crate::storage::{
    Meeting, MeetingDetailDto, MeetingDto, MeetingVisibility, Storage, StorageError, SyncOperation,
    iso8601_utc, now_ms,
};
use crate::stt::deepgram::DeepgramConfig;
use crate::stt::live::WindowConfig;
use crate::stt::model::{DownloadProgress, ModelError, ModelStatus, ModelStore, SMALL_MODEL};
use crate::stt::whisper::WhisperCli;
use crate::stt::{DeepgramRegion, SttProvider, TranscriptSegment};
use crate::sync::{
    AuthResult, AutomationRequest, AutomationScope, PautaAccountStatus, SearchAccount, SearchHit,
    SearchSourceRef, SharingUpdateResult, SyncClient, SyncError, SyncReport, WorkspaceMemberDto,
    WorkspaceSummary,
};

const SETTING_CONSENT: &str = "consent_accepted";
const SETTING_MICROPHONE: &str = "microphone_id";
const SETTING_MODE: &str = "transcription_mode";
const SETTING_WHISPER_CLI: &str = "whisper_cli_path";
const SETTING_STT_PROVIDER: &str = "stt_provider";
const SETTING_DEEPGRAM_REGION: &str = "deepgram_region";
const SETTING_DEEPGRAM_DIARIZE: &str = "deepgram_diarize";
const SETTING_CODEX_HOST_ID: &str = "codex_ext_agent_host_id";
const SETTING_PAUTA_API_URL: &str = "pauta_api_base_url";
const SETTING_PAUTA_WORKSPACE_ID: &str = "pauta_active_workspace_id";
const SETTING_PAUTA_WORKSPACE_NAME: &str = "pauta_active_workspace_name";
const SETTING_PAUTA_WORKSPACE_ROLE: &str = "pauta_active_workspace_role";
const SETTING_PAUTA_SESSION_EXPIRED: &str = "pauta_session_expired";
const SETTING_PAUTA_LAST_SYNCED_AT: &str = "pauta_last_synced_at";

/// Erro devolvido à UI: código estável + mensagem genérica em pt-BR (nunca conteúdo).
#[derive(Debug, Clone, Serialize)]
pub struct CommandError {
    pub code: String,
    pub message: String,
}

impl CommandError {
    fn new(code: &str, message: &str) -> Self {
        Self {
            code: code.into(),
            message: message.into(),
        }
    }
}

impl From<StorageError> for CommandError {
    fn from(e: StorageError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<SessionError> for CommandError {
    fn from(e: SessionError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<ModelError> for CommandError {
    fn from(e: ModelError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<crate::session::BackendError> for CommandError {
    fn from(e: crate::session::BackendError) -> Self {
        Self::new(e.code, &e.to_string())
    }
}

impl From<SecretError> for CommandError {
    fn from(e: SecretError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<CodexError> for CommandError {
    fn from(e: CodexError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<OAuthError> for CommandError {
    fn from(e: OAuthError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<SyncError> for CommandError {
    fn from(e: SyncError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

impl From<ChatError> for CommandError {
    fn from(e: ChatError) -> Self {
        Self::new(e.code(), &e.to_string())
    }
}

type CmdResult<T> = Result<T, CommandError>;

pub struct AppState {
    storage: Arc<Mutex<Storage>>,
    models: Arc<ModelStore>,
    secrets: Arc<dyn SecretStore>,
    sync: Arc<SyncClient>,
    data_dir: PathBuf,
    resource_dir: Option<PathBuf>,
    temp_root: PathBuf,
    recording: Mutex<Option<RecordingSession>>,
    download_cancel: Arc<AtomicBool>,
    downloading: Arc<AtomicBool>,
    /// Geração do escopo Pauta (conta, workspace, exclusões). Toda mudança incrementa,
    /// descartando respostas de chat em voo mesmo em A → B → A (Spec 006).
    scope_epoch: Arc<AtomicU64>,
    codex_session: Arc<CodexSessionGate>,
    logger: Logger,
}

impl AppState {
    fn init(app: &AppHandle) -> Result<Self, Box<dyn std::error::Error>> {
        let logger = Logger::stderr();
        let data_dir = app.path().app_data_dir()?;
        std::fs::create_dir_all(&data_dir)?;
        let temp_root = data_dir.join("tmp-audio");
        // Áudio temporário de uma execução que caiu nunca fica no disco.
        let removed = temp::cleanup_orphans(&temp_root).unwrap_or(0);
        let mut storage = Storage::open(&data_dir.join("pauta.sqlite3"))?;
        let recovered = storage.recover_interrupted()?;
        logger.info(
            "app.started",
            &[
                ("recovered_meetings", LogValue::from(recovered.len())),
                ("orphan_temp_removed", LogValue::from(removed)),
            ],
        );
        let secrets: Arc<dyn SecretStore> = Arc::new(WindowsCredentialStore::default());
        let sync = Arc::new(SyncClient::new(secrets.clone(), logger.clone()));
        Ok(Self {
            storage: Arc::new(Mutex::new(storage)),
            models: Arc::new(ModelStore::new(&data_dir.join("models"), SMALL_MODEL)),
            secrets,
            sync,
            resource_dir: app.path().resource_dir().ok(),
            data_dir,
            temp_root,
            recording: Mutex::new(None),
            download_cancel: Arc::new(AtomicBool::new(false)),
            downloading: Arc::new(AtomicBool::new(false)),
            scope_epoch: Arc::new(AtomicU64::new(0)),
            codex_session: Arc::new(CodexSessionGate::default()),
            logger,
        })
    }

    fn bump_scope(&self) {
        self.scope_epoch.fetch_add(1, Ordering::SeqCst);
    }

    fn storage(&self) -> MutexGuard<'_, Storage> {
        self.storage.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn recording(&self) -> MutexGuard<'_, Option<RecordingSession>> {
        self.recording.lock().unwrap_or_else(|e| e.into_inner())
    }

    /// `whisper-cli.exe`: caminho configurado, recurso empacotado ou pasta de dados.
    fn whisper_cli(&self) -> Option<PathBuf> {
        let configured = self
            .storage()
            .get_setting(SETTING_WHISPER_CLI)
            .ok()
            .flatten()
            .map(PathBuf::from);
        let candidates = configured.into_iter().chain(
            [
                self.resource_dir.as_ref().map(|r| r.join("whisper")),
                Some(self.data_dir.join("whisper")),
            ]
            .into_iter()
            .flatten()
            .map(|d| d.join("whisper-cli.exe")),
        );
        candidates.into_iter().find(|p| p.is_file())
    }

    fn model_info(&self) -> ModelInfo {
        let spec = self.models.spec();
        ModelInfo {
            name: spec.name,
            status: self.models.status(),
            approx_size_bytes: spec.approx_size_bytes,
            path: self.models.path().display().to_string(),
            downloading: self.downloading.load(Ordering::SeqCst),
            engine_available: self.whisper_cli().is_some(),
        }
    }

    fn is_sync_opted_in(&self) -> bool {
        let has_session = self
            .secrets
            .get_pauta_session()
            .ok()
            .flatten()
            .is_some();
        if !has_session {
            return false;
        }
        self.storage()
            .get_setting(SETTING_PAUTA_WORKSPACE_ID)
            .ok()
            .flatten()
            .is_some_and(|w| !w.trim().is_empty())
    }

    fn maybe_enqueue_upsert(&self, meeting_id: &str) {
        if self.is_sync_opted_in() {
            let _ = self.storage().enqueue_sync_upsert(meeting_id);
        }
    }

    fn account_status(&self) -> CmdResult<PautaAccountStatus> {
        let session = self.secrets.get_pauta_session().ok().flatten();
        let s = self.storage();
        let api_base_url = session
            .as_ref()
            .map(|c| c.api_base_url.clone())
            .or_else(|| s.get_setting(SETTING_PAUTA_API_URL).ok().flatten());
        let session_expired =
            session.is_none() && s.get_setting(SETTING_PAUTA_SESSION_EXPIRED)?.as_deref() == Some("true");
        let active_workspace_id = s.get_setting(SETTING_PAUTA_WORKSPACE_ID)?;
        let active_workspace_name = s.get_setting(SETTING_PAUTA_WORKSPACE_NAME)?;
        let active_workspace_role = s.get_setting(SETTING_PAUTA_WORKSPACE_ROLE)?;
        let last_synced_at = s.get_setting(SETTING_PAUTA_LAST_SYNCED_AT)?;
        let pending_sync_count = s.count_sync_queue()?;
        Ok(PautaAccountStatus {
            connected: session.is_some(),
            session_expired,
            api_base_url,
            user_id: session.as_ref().map(|c| c.user_id.clone()),
            user_email: session.as_ref().map(|c| c.user_email.clone()),
            user_name: session.as_ref().map(|c| c.user_name.clone()),
            active_workspace_id,
            active_workspace_name,
            active_workspace_role,
            pending_sync_count,
            last_synced_at,
        })
    }
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ModelInfo {
    pub name: &'static str,
    pub status: ModelStatus,
    pub approx_size_bytes: u64,
    pub path: String,
    pub downloading: bool,
    /// O executável `whisper-cli` foi encontrado.
    pub engine_available: bool,
}

#[derive(Debug, Clone, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AppStatus {
    pub consent_accepted: bool,
    pub microphone_id: Option<String>,
    pub transcription_mode: TranscriptionMode,
    pub stt_provider: SttProvider,
    pub deepgram_region: DeepgramRegion,
    pub deepgram_diarize: bool,
    pub has_deepgram_api_key: bool,
    pub codex_connected: bool,
    pub codex_account_label: Option<String>,
    pub model: ModelInfo,
    pub active_meeting_id: Option<String>,
    pub account: PautaAccountStatus,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct GapEvent<'a> {
    meeting_id: &'a str,
    gap: &'a CaptureGap,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct SegmentsEvent<'a> {
    meeting_id: &'a str,
    segments: &'a [TranscriptSegment],
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct PartialEvent<'a> {
    meeting_id: &'a str,
    segment: &'a TranscriptSegment,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct ReconnectingEvent<'a> {
    meeting_id: &'a str,
    reconnecting: bool,
}

#[derive(Clone, Serialize)]
#[serde(rename_all = "camelCase")]
struct LevelEvent {
    source: AudioSource,
    level: SignalLevel,
}

fn set_pill_visible(app: &AppHandle, visible: bool) {
    if let Some(w) = app.get_webview_window("pill") {
        let _ = if visible { w.show() } else { w.hide() };
    }
}

/// Repassa os eventos da sessão para as janelas.
struct TauriObserver {
    app: AppHandle,
}

impl SessionObserver for TauriObserver {
    fn on_status(&self, meeting: &Meeting) {
        set_pill_visible(
            &self.app,
            matches!(
                meeting.status,
                MeetingStatus::Recording | MeetingStatus::Paused
            ),
        );
        let _ = self.app.emit("meeting://status", MeetingDto::from(meeting));
    }
    fn on_gap(&self, meeting_id: &str, gap: &CaptureGap) {
        let _ = self.app.emit("capture://gap", GapEvent { meeting_id, gap });
    }
    fn on_segments(&self, meeting_id: &str, segments: &[TranscriptSegment]) {
        let _ = self.app.emit(
            "transcript://segments",
            SegmentsEvent {
                meeting_id,
                segments,
            },
        );
    }
    fn on_partial(&self, meeting_id: &str, segment: &TranscriptSegment) {
        let _ = self.app.emit(
            "transcript://partial",
            PartialEvent {
                meeting_id,
                segment,
            },
        );
    }
    fn on_reconnecting(&self, meeting_id: &str, reconnecting: bool) {
        let _ = self.app.emit(
            "stt://reconnecting",
            ReconnectingEvent {
                meeting_id,
                reconnecting,
            },
        );
    }
    fn on_level(&self, source: AudioSource, level: SignalLevel) {
        let _ = self
            .app
            .emit("capture://level", LevelEvent { source, level });
    }
}

// ---------------------------------------------------------------------------
// Onboarding e ajustes

#[tauri::command]
fn get_app_status(state: State<'_, AppState>) -> CmdResult<AppStatus> {
    let s = state.storage();
    let consent = s.get_setting(SETTING_CONSENT)?.as_deref() == Some("true");
    let microphone_id = s.get_setting(SETTING_MICROPHONE)?;
    let mode = s
        .get_setting(SETTING_MODE)?
        .and_then(|m| TranscriptionMode::parse(&m))
        .unwrap_or(TranscriptionMode::Live);
    let stt_provider = s
        .get_setting(SETTING_STT_PROVIDER)?
        .and_then(|p| SttProvider::parse(&p))
        .unwrap_or(SttProvider::LocalWhisper);
    let deepgram_region = s
        .get_setting(SETTING_DEEPGRAM_REGION)?
        .and_then(|r| DeepgramRegion::parse(&r))
        .unwrap_or(DeepgramRegion::Us);
    let deepgram_diarize = s.get_setting(SETTING_DEEPGRAM_DIARIZE)?.as_deref() == Some("true");
    drop(s);
    let has_deepgram_api_key = state.secrets.has_deepgram_api_key().unwrap_or(false);
    let codex_creds = state.secrets.get_codex_credentials().ok().flatten();
    let codex_connected = codex_creds.is_some();
    let codex_account_label = codex_creds.and_then(|c| c.account_label.clone());
    let active = state
        .recording()
        .as_ref()
        .map(|r| r.meeting_id().to_string());
    let account = state.account_status()?;
    Ok(AppStatus {
        consent_accepted: consent,
        microphone_id,
        transcription_mode: mode,
        stt_provider,
        deepgram_region,
        deepgram_diarize,
        has_deepgram_api_key,
        codex_connected,
        codex_account_label,
        model: state.model_info(),
        active_meeting_id: active,
        account,
    })
}

/// Passo 1 do onboarding: o usuário confirmou que o loopback captura todo o áudio do
/// sistema e que vai avisar os participantes.
#[tauri::command]
fn accept_consent(state: State<'_, AppState>) -> CmdResult<()> {
    state.storage().set_setting(SETTING_CONSENT, "true")?;
    state.logger.info("onboarding.consent_accepted", &[]);
    Ok(())
}

#[tauri::command]
async fn list_microphones() -> CmdResult<Vec<AudioDevice>> {
    tauri::async_runtime::spawn_blocking(windows_wasapi::list_input_devices)
        .await
        .map_err(|_| CommandError::new("internal", "falha interna"))?
        .map_err(Into::into)
}

/// Nível do microfone durante `duration_ms` (padrão 300 ms), para o medidor da UI.
#[tauri::command]
async fn measure_microphone_level(
    device_id: Option<String>,
    duration_ms: Option<u64>,
) -> CmdResult<SignalLevel> {
    let duration = Duration::from_millis(duration_ms.unwrap_or(300).clamp(50, 3_000));
    tauri::async_runtime::spawn_blocking(move || {
        windows_wasapi::measure_input_level(device_id, duration)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?
    .map_err(Into::into)
}

#[tauri::command]
fn set_microphone(state: State<'_, AppState>, device_id: String) -> CmdResult<()> {
    state
        .storage()
        .set_setting(SETTING_MICROPHONE, &device_id)?;
    Ok(())
}

#[tauri::command]
fn set_transcription_mode(state: State<'_, AppState>, mode: TranscriptionMode) -> CmdResult<()> {
    state.storage().set_setting(SETTING_MODE, mode.as_str())?;
    Ok(())
}

#[tauri::command]
fn set_stt_provider(state: State<'_, AppState>, provider: SttProvider) -> CmdResult<()> {
    state
        .storage()
        .set_setting(SETTING_STT_PROVIDER, provider.as_str())?;
    state.logger.info(
        "settings.stt_provider_changed",
        &[("provider", LogValue::Code(provider.as_str()))],
    );
    Ok(())
}

#[tauri::command]
fn set_deepgram_region(state: State<'_, AppState>, region: DeepgramRegion) -> CmdResult<()> {
    state
        .storage()
        .set_setting(SETTING_DEEPGRAM_REGION, region.as_str())?;
    Ok(())
}

#[tauri::command]
fn set_deepgram_diarize(state: State<'_, AppState>, enabled: bool) -> CmdResult<()> {
    state.storage().set_setting(
        SETTING_DEEPGRAM_DIARIZE,
        if enabled { "true" } else { "false" },
    )?;
    Ok(())
}

#[tauri::command]
fn set_deepgram_api_key(state: State<'_, AppState>, mut api_key: String) -> CmdResult<()> {
    let res = state.secrets.set_deepgram_api_key(&api_key);
    unsafe {
        for b in api_key.as_bytes_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    api_key.clear();
    res?;
    state.logger.info("settings.deepgram_key_saved", &[]);
    Ok(())
}

#[tauri::command]
fn delete_deepgram_api_key(state: State<'_, AppState>) -> CmdResult<()> {
    state.secrets.delete_deepgram_api_key()?;
    state.logger.info("settings.deepgram_key_deleted", &[]);
    Ok(())
}

// ---------------------------------------------------------------------------
// Modelo `small`

#[tauri::command]
fn get_model_status(state: State<'_, AppState>) -> CmdResult<ModelInfo> {
    Ok(state.model_info())
}

/// Confere o SHA-256 do modelo instalado (rejeita e apaga se estiver corrompido).
#[tauri::command]
async fn verify_model(app: AppHandle) -> CmdResult<ModelInfo> {
    let models = app.state::<AppState>().models.clone();
    let r = tauri::async_runtime::spawn_blocking(move || models.open_verified().map(drop))
        .await
        .map_err(|_| CommandError::new("internal", "falha interna"))?;
    let state = app.state::<AppState>();
    let info = state.model_info();
    let _ = app.emit("model://status", &info);
    r?;
    Ok(info)
}

/// Inicia (ou retoma) o download do modelo em segundo plano. Progresso e resultado
/// chegam pelos eventos `model://progress` e `model://status`.
#[tauri::command]
fn start_model_download(app: AppHandle, state: State<'_, AppState>) -> CmdResult<ModelInfo> {
    if state.downloading.swap(true, Ordering::SeqCst) {
        return Ok(state.model_info());
    }
    state.download_cancel.store(false, Ordering::SeqCst);
    let models = state.models.clone();
    let cancel = state.download_cancel.clone();
    let downloading = state.downloading.clone();
    let logger = state.logger.clone();
    let handle = app.clone();
    std::thread::spawn(move || {
        logger.info(
            "model.download_started",
            &[("resume_from", LogValue::U64(models.resume_offset()))],
        );
        let mut last_emit = std::time::Instant::now() - Duration::from_secs(1);
        let mut on_progress = |p: DownloadProgress| {
            if last_emit.elapsed() >= Duration::from_millis(200)
                || Some(p.downloaded_bytes) == p.total_bytes
            {
                let _ = handle.emit("model://progress", p);
                last_emit = std::time::Instant::now();
            }
        };
        let r = models.download(&mut on_progress, &cancel);
        downloading.store(false, Ordering::SeqCst);
        match &r {
            Ok(_) => logger.info("model.installed", &[]),
            Err(e) => logger.warn(
                "model.download_failed",
                &[("code", LogValue::Code(e.code()))],
            ),
        }
        let state = handle.state::<AppState>();
        let _ = handle.emit("model://status", state.model_info());
        if let Err(e) = r {
            let _ = handle.emit("model://error", CommandError::from(e));
        }
    });
    Ok(state.model_info())
}

#[tauri::command]
fn cancel_model_download(state: State<'_, AppState>) -> CmdResult<()> {
    state.download_cancel.store(true, Ordering::SeqCst);
    Ok(())
}

// ---------------------------------------------------------------------------
// Gravação

fn start_session(
    app: &AppHandle,
    state: &AppState,
    meeting_id: String,
    mode: TranscriptionMode,
    provider: SttProvider,
    mic: Option<String>,
) -> CmdResult<MeetingDto> {
    let mut slot = state.recording();
    if slot.is_some() {
        return Err(CommandError::new(
            "already_recording",
            "já existe uma gravação em andamento",
        ));
    }
    let cfg = SessionConfig {
        meeting_id: meeting_id.clone(),
        mode,
        temp_root: state.temp_root.clone(),
        window: WindowConfig::default(),
        gap_tolerance_100ns: 20_000,
    };
    let session = match provider {
        SttProvider::LocalWhisper => {
            // O guard fica com o motor durante a sessão inteira (sem TOCTOU no modelo).
            // INV-04: caminho local nunca instancia nem aciona o cliente Deepgram.
            let model = Arc::new(state.models.open_verified()?);
            let cli = state.whisper_cli().ok_or_else(|| {
                CommandError::new(
                    "engine_not_found",
                    "o executável whisper-cli não foi encontrado",
                )
            })?;
            let engine = WhisperCli::new(
                cli,
                model,
                state.temp_root.join(&meeting_id).join("whisper"),
            );
            RecordingSession::start(
                cfg,
                Box::new(WasapiBackend::new(mic)),
                Box::new(engine),
                state.storage.clone(),
                Arc::new(TauriObserver { app: app.clone() }),
                state.logger.clone(),
            )?
        }
        SttProvider::Deepgram => {
            let api_key = state.secrets.get_deepgram_api_key()?.ok_or_else(|| {
                CommandError::new(
                    "api_key_required",
                    "cadastre uma chave da Deepgram nos Ajustes antes de gravar na nuvem",
                )
            })?;
            let (region, diarize) = {
                let s = state.storage();
                let r = s
                    .get_setting(SETTING_DEEPGRAM_REGION)?
                    .and_then(|v| DeepgramRegion::parse(&v))
                    .unwrap_or(DeepgramRegion::Us);
                let d = s.get_setting(SETTING_DEEPGRAM_DIARIZE)?.as_deref() == Some("true");
                (r, d)
            };
            let dg_cfg = DeepgramConfig {
                region,
                diarize,
                ..DeepgramConfig::default()
            };
            RecordingSession::start_deepgram(
                cfg,
                Box::new(WasapiBackend::new(mic)),
                dg_cfg,
                api_key,
                state.storage.clone(),
                Arc::new(TauriObserver { app: app.clone() }),
                state.logger.clone(),
            )?
        }
    };
    *slot = Some(session);
    drop(slot);
    let m = state
        .storage()
        .meeting(&meeting_id)?
        .ok_or(StorageError::NotFound)?;
    Ok(MeetingDto::from(&m))
}

#[derive(Debug, Clone, serde::Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct StartRecordingRequest {
    pub title: Option<String>,
    pub microphone_id: Option<String>,
    pub mode: Option<TranscriptionMode>,
    pub stt_provider: Option<SttProvider>,
}

/// Cria a reunião e começa a gravar (exige consentimento e, conforme o provedor
/// escolhido, modelo Whisper verificado ou chave da Deepgram no cofre).
#[tauri::command]
fn start_recording(
    app: AppHandle,
    state: State<'_, AppState>,
    request: StartRecordingRequest,
) -> CmdResult<MeetingDto> {
    let (consent, saved_mic, saved_provider) = {
        let s = state.storage();
        (
            s.get_setting(SETTING_CONSENT)?.as_deref() == Some("true"),
            s.get_setting(SETTING_MICROPHONE)?,
            s.get_setting(SETTING_STT_PROVIDER)?
                .and_then(|p| SttProvider::parse(&p))
                .unwrap_or(SttProvider::LocalWhisper),
        )
    };
    if !consent {
        return Err(CommandError::new(
            "consent_required",
            "aceite o aviso de captura antes de gravar",
        ));
    }
    let provider = request.stt_provider.unwrap_or(saved_provider);
    let mode = match provider {
        SttProvider::Deepgram => TranscriptionMode::Live,
        SttProvider::LocalWhisper => request.mode.unwrap_or(TranscriptionMode::Live),
    };
    let meeting = state.storage().create_meeting_with_provider(
        request.title.as_deref().unwrap_or(""),
        mode,
        provider,
    )?;
    let mic = request.microphone_id.or(saved_mic);
    match start_session(&app, &state, meeting.id.clone(), mode, provider, mic) {
        Ok(m) => Ok(m),
        Err(e) => {
            // Sem sessão, a reunião em rascunho não tem conteúdo: não deixa lixo.
            if let Ok(Some(m)) = state.storage().meeting(&meeting.id)
                && m.status == MeetingStatus::Draft
            {
                let _ = state.storage().delete_meeting(&meeting.id);
            }
            Err(e)
        }
    }
}

#[tauri::command]
fn pause_recording(state: State<'_, AppState>) -> CmdResult<MeetingDto> {
    let slot = state.recording();
    let s = slot
        .as_ref()
        .ok_or_else(|| CommandError::new("not_recording", "nenhuma gravação em andamento"))?;
    Ok(MeetingDto::from(&s.pause()?))
}

#[tauri::command]
fn resume_recording(state: State<'_, AppState>) -> CmdResult<MeetingDto> {
    let slot = state.recording();
    let s = slot
        .as_ref()
        .ok_or_else(|| CommandError::new("not_recording", "nenhuma gravação em andamento"))?;
    Ok(MeetingDto::from(&s.resume()?))
}

/// Duração gravada até agora, sem as pausas (cronômetro da UI e da pill).
#[tauri::command]
fn recording_elapsed_ms(state: State<'_, AppState>) -> CmdResult<Option<u64>> {
    Ok(state.recording().as_ref().map(|s| s.elapsed_ms()))
}

/// Encerra a captura e devolve a reunião em `finalizing`; a transcrição do que falta
/// termina em segundo plano e chega por `meeting://status`.
#[tauri::command]
fn stop_recording(state: State<'_, AppState>) -> CmdResult<MeetingDto> {
    let mut session = state
        .recording()
        .take()
        .ok_or_else(|| CommandError::new("not_recording", "nenhuma gravação em andamento"))?;
    let m = session.begin_stop()?;
    let meeting_id = m.id.clone();
    let should_enqueue = state.is_sync_opted_in();
    let storage = state.storage.clone();
    let logger = state.logger.clone();
    std::thread::spawn(move || {
        match session.wait() {
            Ok(_) if should_enqueue => {
                let mut s = storage.lock().unwrap_or_else(|e| e.into_inner());
                let _ = s.enqueue_sync_upsert(&meeting_id);
            }
            Ok(_) => {}
            Err(e) => {
                logger.error(
                    "session.finish_failed",
                    &[("code", LogValue::Code(e.code()))],
                );
            }
        }
    });
    Ok(MeetingDto::from(&m))
}

/// "Tentar novamente" numa reunião com falha:
/// - `Capture` / `Transcription`: retoma uma nova gravação na mesma reunião;
/// - `Finalization`: exige que o áudio temporário saia do disco antes de concluir como `transcribed`;
/// - `Persistence`: recusa promover silenciosamente para `transcribed` porque lacunas ou segmentos
///   podem não ter sido gravados no banco (o conteúdo já salvo continua acessível em leitura).
fn retry_finalization_or_persistence(
    storage: &mut Storage,
    temp_root: &std::path::Path,
    logger: &Logger,
    id: &str,
    stage: FailureStage,
) -> CmdResult<Meeting> {
    match stage {
        FailureStage::Persistence => Err(CommandError::new(
            "persistence_unrecoverable",
            "falha de persistência não pode ser marcada como completa; os segmentos salvos seguem acessíveis",
        )),
        FailureStage::Finalization => {
            temp::discard_meeting(temp_root, id).map_err(|e| {
                logger.error(
                    "meeting.temp_not_discarded",
                    &[("io", LogValue::Code(crate::session::io_code(e.kind())))],
                );
                CommandError::new(
                    "temp_not_discarded",
                    "não foi possível apagar o áudio temporário da reunião",
                )
            })?;
            storage.apply_event(id, MeetingEvent::Retry)?;
            let done = storage.apply_event(id, MeetingEvent::CompleteTranscription)?;
            Ok(done)
        }
        FailureStage::Capture | FailureStage::Transcription | FailureStage::AiProcessing => {
            Err(CommandError::new(
                "invalid_transition",
                "etapa requer nova sessão ou reprocessamento de resumo",
            ))
        }
    }
}

#[tauri::command]
fn retry_meeting(app: AppHandle, state: State<'_, AppState>, id: String) -> CmdResult<MeetingDto> {
    let m = state
        .storage()
        .meeting(&id)?
        .ok_or(StorageError::NotFound)?;
    if m.remote_readonly {
        return Err(StorageError::ReadOnly.into());
    }
    if m.status != MeetingStatus::Failed {
        return Err(CommandError::new(
            "invalid_transition",
            "a reunião não está com falha",
        ));
    }
    match m.failed_stage {
        Some(stage @ (FailureStage::Finalization | FailureStage::Persistence)) => {
            let mut s = state.storage();
            let done = retry_finalization_or_persistence(
                &mut s,
                &state.temp_root,
                &state.logger,
                &id,
                stage,
            )?;
            drop(s);
            let _ = app.emit("meeting://status", MeetingDto::from(&done));
            Ok(MeetingDto::from(&done))
        }
        _ => {
            let mic = state.storage().get_setting(SETTING_MICROPHONE)?;
            start_session(&app, &state, id, m.mode, m.stt_provider, mic)
        }
    }
}

// ---------------------------------------------------------------------------
// Reuniões

#[tauri::command]
fn list_meetings(state: State<'_, AppState>) -> CmdResult<Vec<MeetingDto>> {
    Ok(state
        .storage()
        .list_meetings()?
        .iter()
        .map(MeetingDto::from)
        .collect())
}

#[tauri::command]
fn get_meeting(state: State<'_, AppState>, id: String) -> CmdResult<MeetingDetailDto> {
    let d = state
        .storage()
        .meeting_detail(&id)?
        .ok_or(StorageError::NotFound)?;
    Ok(MeetingDetailDto::from(&d))
}

#[tauri::command]
fn rename_meeting(state: State<'_, AppState>, id: String, title: String) -> CmdResult<MeetingDto> {
    let mut s = state.storage();
    s.rename_meeting(&id, &title)?;
    let m = s.meeting(&id)?.ok_or(StorageError::NotFound)?;
    drop(s);
    state.maybe_enqueue_upsert(&id);
    Ok(MeetingDto::from(&m))
}

/// Exclusão permanente: SQLite (reunião, segmentos, lacunas) e áudio temporário.
#[tauri::command]
fn delete_meeting(state: State<'_, AppState>, id: String) -> CmdResult<bool> {
    if state
        .recording()
        .as_ref()
        .is_some_and(|r| r.meeting_id() == id)
    {
        return Err(CommandError::new(
            "meeting_in_use",
            "encerre a gravação antes de excluir",
        ));
    }
    let m = state.storage().meeting(&id)?;
    if let Some(ref existing) = m {
        if existing.remote_readonly {
            return Err(StorageError::ReadOnly.into());
        }
        if existing.status == MeetingStatus::Finalizing {
            return Err(CommandError::new(
                "meeting_in_use",
                "aguarde a finalização antes de excluir",
            ));
        }
    }
    // Áudio primeiro: se ele não sair do disco, a exclusão não é declarada e a
    // reunião continua visível para tentar de novo.
    temp::discard_meeting(&state.temp_root, &id).map_err(|e| {
        state.logger.error(
            "meeting.temp_not_discarded",
            &[("io", LogValue::Code(crate::session::io_code(e.kind())))],
        );
        CommandError::new(
            "temp_not_discarded",
            "não foi possível apagar o áudio temporário da reunião",
        )
    })?;
    let enqueue_remote = state.is_sync_opted_in();
    state.bump_scope();
    let deleted = state
        .storage()
        .delete_user_meeting(&id, enqueue_remote)?;
    state
        .logger
        .info("meeting.deleted", &[("found", LogValue::Bool(deleted))]);
    Ok(deleted)
}

// ---------------------------------------------------------------------------
// Codex App Server (SIWC OSS), notas manuais, templates e resumos (Spec 004)

fn resolve_codex_runner() -> CodexRunnerConfig {
    if let Ok(bin) = std::env::var("PAUTA_CODEX_BIN")
        && !bin.trim().is_empty()
    {
        return CodexRunnerConfig {
            command: PathBuf::from(bin),
            ..CodexRunnerConfig::default()
        };
    }
    if let Ok(appdata) = std::env::var("APPDATA") {
        let js = PathBuf::from(appdata)
            .join("npm")
            .join("node_modules")
            .join("@openai")
            .join("codex")
            .join("bin")
            .join("codex.js");
        if js.is_file() {
            return CodexRunnerConfig {
                command: PathBuf::from("node"),
                prefix_args: vec![js.display().to_string()],
                ..CodexRunnerConfig::default()
            };
        }
    }
    CodexRunnerConfig::default()
}

#[tauri::command]
fn get_codex_status(state: State<'_, AppState>) -> CmdResult<CodexStatus> {
    let creds = state.secrets.get_codex_credentials()?;
    let runner = resolve_codex_runner();
    let codex_available = runner.command.is_file()
        || runner.command == std::path::Path::new("codex")
        || runner.command == std::path::Path::new("node");
    Ok(CodexStatus {
        connected: creds.is_some(),
        account_label: creds.and_then(|c| c.account_label.clone()),
        codex_available,
    })
}

#[tauri::command]
fn disconnect_codex(state: State<'_, AppState>) -> CmdResult<()> {
    state.codex_session.disconnect(state.secrets.as_ref())?;
    state.bump_scope();
    state.logger.info("codex.disconnected", &[]);
    Ok(())
}

/// Fluxo oficial "Sign in with ChatGPT" (SIWC OSS) com PKCE S256 e callback loopback.
#[tauri::command]
async fn start_codex_login(state: State<'_, AppState>) -> CmdResult<CodexStatus> {
    let generation = state.codex_session.generation();
    let ext_host_id = {
        let mut s = state.storage();
        if let Some(existing) = s.get_setting(SETTING_CODEX_HOST_ID)? {
            existing
        } else {
            let created = format!("urn:uuid:{}", uuid::Uuid::now_v7());
            s.set_setting(SETTING_CODEX_HOST_ID, &created)?;
            created
        }
    };

    let verifier = generate_pkce_verifier();
    let challenge = compute_s256_challenge(&verifier);
    let oauth_state = uuid::Uuid::now_v7().to_string();
    let nonce = uuid::Uuid::now_v7().to_string();
    let authorize_url = build_siwc_authorize_url(&oauth_state, &nonce, &challenge, &ext_host_id);

    let secrets = state.secrets.clone();
    let codex_session = state.codex_session.clone();
    let logger = state.logger.clone();

    let creds = tauri::async_runtime::spawn_blocking(move || -> Result<crate::secrets::CodexCredentials, OAuthError> {
        use std::io::{Read, Write};
        use std::net::TcpListener;

        let listener = TcpListener::bind("127.0.0.1:1455").map_err(|_| OAuthError::InvalidCallback)?;
        let _ = listener.set_nonblocking(true);

        // Abre o navegador padrão do Windows sem passar por `cmd.exe` (evita quebra nos `&` da URL).
        let _ = std::process::Command::new("rundll32.exe")
            .args(["url.dll,FileProtocolHandler", &authorize_url])
            .spawn();

        let deadline = std::time::Instant::now() + Duration::from_secs(300);
        let cb = loop {
            if std::time::Instant::now() >= deadline {
                return Err(OAuthError::Timeout);
            }
            match listener.accept() {
                Ok((mut stream, _)) => {
                    let _ = stream.set_read_timeout(Some(Duration::from_secs(5)));
                    let mut buf = [0u8; 4096];
                    let n = stream.read(&mut buf).unwrap_or(0);
                    let req = String::from_utf8_lossy(&buf[..n]);
                    let target = req
                        .lines()
                        .next()
                        .and_then(|l| l.split_whitespace().nth(1))
                        .unwrap_or("");
                    if !target.starts_with("/auth/callback?") {
                        let _ = stream.write_all(b"HTTP/1.1 404 Not Found\r\nContent-Length: 0\r\nConnection: close\r\n\r\n");
                        continue;
                    }
                    let parsed = parse_oauth_callback(target, &oauth_state);
                    let html = if parsed.is_ok() {
                        "<html><body><h2>Conectado ao Pauta</h2><p>Você já pode fechar esta aba.</p></body></html>"
                    } else {
                        "<html><body><h2>Login não concluído</h2><p>Volte ao Pauta para tentar novamente.</p></body></html>"
                    };
                    let resp = format!(
                        "HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: {}\r\nConnection: close\r\n\r\n{}",
                        html.len(),
                        html
                    );
                    let _ = stream.write_all(resp.as_bytes());
                    break parsed?;
                }
                Err(e) if e.kind() == std::io::ErrorKind::WouldBlock => {
                    std::thread::sleep(Duration::from_millis(100));
                }
                Err(_) => return Err(OAuthError::InvalidCallback),
            }
        };

        let creds = exchange_code_for_tokens(&cb.client_id, &cb.code, &verifier, &nonce, &ext_host_id)?;
        codex_session.connect(secrets.as_ref(), generation, &creds)?;
        logger.info("codex.connected", &[]);
        Ok(creds)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))??;
    state.bump_scope();

    Ok(CodexStatus {
        connected: true,
        account_label: creds.account_label.clone(),
        codex_available: true,
    })
}

#[tauri::command]
fn save_meeting_notes(
    state: State<'_, AppState>,
    meeting_id: String,
    content: String,
) -> CmdResult<()> {
    state.storage().save_meeting_notes(&meeting_id, &content)?;
    state.maybe_enqueue_upsert(&meeting_id);
    Ok(())
}

#[tauri::command]
fn list_summary_templates(state: State<'_, AppState>) -> CmdResult<Vec<SummaryTemplate>> {
    Ok(state.storage().list_summary_templates()?)
}

#[tauri::command]
fn save_custom_template(
    state: State<'_, AppState>,
    id: Option<String>,
    name: String,
    instructions: String,
) -> CmdResult<SummaryTemplate> {
    Ok(state
        .storage()
        .save_custom_template(id.as_deref(), &name, &instructions)?)
}

/// Gera ou reprocessa o resumo estruturado da reunião via Codex App Server.
/// Só executa por ação explícita do usuário (INV-04); nunca perde a transcrição em caso de erro.
#[tauri::command]
async fn generate_meeting_summary(
    app: AppHandle,
    state: State<'_, AppState>,
    meeting_id: String,
    template_id: String,
) -> CmdResult<SummaryVersion> {
    let codex_session = state.codex_session.clone();
    let generation = codex_session.generation();
    let secrets = state.secrets.clone();
    let creds = tauri::async_runtime::spawn_blocking(move || {
        codex_session.ready(secrets.as_ref(), generation, now_ms(), refresh_codex_token)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?
    .map_err(|error| match error {
        OAuthError::AccessDenied => CommandError::from(CodexError::NotConnected),
        error => error.into(),
    })?;

    let (detail, template) = {
        let mut s = state.storage();
        let detail = s
            .meeting_detail(&meeting_id)?
            .ok_or(StorageError::NotFound)?;
        if detail.meeting.remote_readonly {
            return Err(StorageError::ReadOnly.into());
        }
        let template = s
            .get_summary_template(&template_id)?
            .ok_or(StorageError::NotFound)?;

        let ev = if detail.meeting.status == MeetingStatus::Failed
            && detail.meeting.failed_stage == Some(FailureStage::AiProcessing)
        {
            MeetingEvent::Retry
        } else {
            MeetingEvent::StartAiProcessing
        };
        let processing = s.apply_event(&meeting_id, ev)?;
        let _ = app.emit("meeting://status", MeetingDto::from(&processing));
        (detail, template)
    };

    let allowed_ids: std::collections::HashSet<String> =
        detail.segments.iter().map(|s| s.id.clone()).collect();
    let meeting_date = crate::storage::iso8601_utc(detail.meeting.started_at_ms);
    let prompt = build_summary_prompt(
        &detail.meeting.title,
        &meeting_date,
        &template,
        &detail.segments,
        &detail.notes,
    );
    let runner = resolve_codex_runner();
    let logger = state.logger.clone();

    let codex_res = tauri::async_runtime::spawn_blocking(move || {
        run_codex_summary(&runner, &creds, &prompt, &allowed_ids, &logger)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;

    match codex_res {
        Ok(output) => {
            let mut s = state.storage();
            let version = s.save_summary_version(&meeting_id, &template.id, &output)?;
            let ready = s.apply_event(&meeting_id, MeetingEvent::CompleteAiProcessing)?;
            drop(s);
            state.maybe_enqueue_upsert(&meeting_id);
            let _ = app.emit("meeting://status", MeetingDto::from(&ready));
            Ok(version)
        }
        Err(err) => {
            let mut s = state.storage();
            if let Ok(failed) =
                s.apply_event(&meeting_id, MeetingEvent::Fail(FailureStage::AiProcessing))
            {
                let _ = app.emit("meeting://status", MeetingDto::from(&failed));
            }
            Err(err.into())
        }
    }
}

// ---------------------------------------------------------------------------
// Pergunta sobre uma reunião sincronizada (Spec 006 — Fatia 1)

/// Ambiente real do chat: sessão Pauta + workspace ativo + Codex local. O mutex do SQLite
/// só é tomado para leituras curtas, nunca durante HTTP ou o turno do Codex.
struct DesktopChatEnv {
    sync: Arc<SyncClient>,
    secrets: Arc<dyn SecretStore>,
    storage: Arc<Mutex<Storage>>,
    scope_epoch: Arc<AtomicU64>,
    runner: CodexRunnerConfig,
    codex_session: Arc<CodexSessionGate>,
    codex_generation: u64,
}

impl DesktopChatEnv {
    fn new(state: &AppState) -> Self {
        Self {
            sync: state.sync.clone(),
            secrets: state.secrets.clone(),
            storage: state.storage.clone(),
            scope_epoch: state.scope_epoch.clone(),
            runner: resolve_codex_runner(),
            codex_session: state.codex_session.clone(),
            codex_generation: state.codex_session.generation(),
        }
    }
}

fn capture_pauta_scope(
    secrets: &dyn SecretStore,
    storage: &Mutex<Storage>,
    scope_epoch: &AtomicU64,
) -> Option<ChatScope> {
    let epoch = scope_epoch.load(Ordering::SeqCst);
    let session = secrets.get_pauta_session().ok().flatten()?;
    let workspace_id = storage
        .lock()
        .unwrap_or_else(|e| e.into_inner())
        .get_setting(SETTING_PAUTA_WORKSPACE_ID)
        .ok()
        .flatten()
        .filter(|w| !w.trim().is_empty())?;
    if scope_epoch.load(Ordering::SeqCst) != epoch {
        return None;
    }
    Some(ChatScope {
        account: SearchAccount {
            user_id: session.user_id.clone(),
            api_base_url: session.api_base_url.clone(),
        },
        workspace_id,
        epoch,
    })
}

impl ChatEnvironment for DesktopChatEnv {
    fn scope(&self) -> Option<ChatScope> {
        let scope = capture_pauta_scope(self.secrets.as_ref(), &self.storage, &self.scope_epoch)?;
        (self.codex_session.generation() == self.codex_generation).then_some(scope)
    }

    fn codex_connected(&self) -> bool {
        self.secrets
            .get_codex_credentials()
            .ok()
            .flatten()
            .is_some()
    }

    fn synced_meeting_workspace(&self, meeting_id: &str) -> Option<String> {
        let meeting = self
            .storage
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .meeting(meeting_id)
            .ok()
            .flatten()?;
        if meeting.synced_at_ms.is_some() || meeting.remote_readonly {
            meeting.workspace_id
        } else {
            None
        }
    }

    fn pending_local_deletions(&self) -> Result<std::collections::HashSet<String>, SyncError> {
        let storage = self.storage.lock().unwrap_or_else(|e| e.into_inner());
        Ok(storage
            .list_sync_queue()?
            .into_iter()
            .filter(|item| item.operation == SyncOperation::DeleteMeeting)
            .map(|item| item.meeting_id)
            .collect())
    }

    fn search(
        &self,
        scope: &ChatScope,
        meeting_ids: Option<&[String]>,
        question: &str,
    ) -> Result<Vec<SearchHit>, SyncError> {
        self.sync
            .search(&scope.account, &scope.workspace_id, meeting_ids, question)
    }

    fn revalidate(&self, scope: &ChatScope, sources: &[SearchSourceRef]) -> Result<(), SyncError> {
        self.sync.revalidate_sources(&scope.account, &scope.workspace_id, sources)
    }

    fn run_codex(
        &self,
        scope: &ChatScope,
        prompt: &str,
        output_schema: &serde_json::Value,
    ) -> Result<String, ChatError> {
        if self.scope().as_ref() != Some(scope) {
            return Err(ChatError::ScopeChanged);
        }
        let creds = self
            .codex_session
            .ready(
                self.secrets.as_ref(),
                self.codex_generation,
                now_ms(),
                refresh_codex_token,
            )
            .map_err(|error| match error {
                OAuthError::AccessDenied => ChatError::ScopeChanged,
                error => ChatError::OAuth(error),
            })?;
        if self.scope().as_ref() != Some(scope) {
            return Err(ChatError::ScopeChanged);
        }
        run_codex_turn_while(&self.runner, &creds, prompt, output_schema, || {
            self.scope_epoch.load(Ordering::SeqCst) == scope.epoch
                && self.codex_session.generation() == self.codex_generation
        })
        .map_err(|error| match error {
            CodexError::Cancelled => ChatError::ScopeChanged,
            error => ChatError::Codex(error),
        })
    }
}

/// Pergunta explícita sobre uma reunião sincronizada do workspace ativo. Não passa pela
/// máquina de estados do resumo e não grava pergunta nem resposta no SQLite.
#[tauri::command]
async fn ask_meeting_question(
    state: State<'_, AppState>,
    meeting_id: String,
    question: String,
) -> CmdResult<MeetingAnswer> {
    let env = DesktopChatEnv::new(&state);
    let logger = state.logger.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        answer_meeting_question(&env, &meeting_id, &question, &logger)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;
    finish_chat_command(&state, res)
}

/// Sessão Pauta expirada durante busca ou pergunta: invalida o escopo e marca a sessão.
fn finish_chat_command<T>(state: &AppState, res: Result<T, ChatError>) -> CmdResult<T> {
    match res {
        Ok(value) => Ok(value),
        Err(ChatError::Sync(SyncError::SessionExpired)) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
async fn pauta_automation_request(
    state: State<'_, AppState>,
    scope: AutomationScope,
    request: AutomationRequest,
) -> CmdResult<serde_json::Value> {
    let sync = state.sync.clone();
    let secrets = state.secrets.clone();
    let storage = state.storage.clone();
    let epoch = state.scope_epoch.clone();
    let result = tauri::async_runtime::spawn_blocking(move || {
        let current = || capture_pauta_scope(secrets.as_ref(), &storage, &epoch);
        let initial = current().ok_or(SyncError::NotConnected)?;
        if initial.workspace_id != scope.workspace_id
            || initial.account.user_id != scope.user_id
            || initial.account.api_base_url != scope.api_base_url
        {
            return Err(SyncError::AccountChanged);
        }
        let response = sync.automation_request(&initial.account, &initial.workspace_id, request);
        if !matches!(response, Err(SyncError::SessionExpired))
            && current().as_ref() != Some(&initial)
        {
            return Err(SyncError::AccountChanged);
        }
        response
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;
    finish_chat_command(&state, result.map_err(ChatError::Sync))
}

/// Busca textual global no workspace ativo (Spec 006 — Fatia 2). Exige só a sessão Pauta;
/// nunca chama o Codex e não grava termos nem resultados no SQLite.
#[tauri::command]
async fn search_workspace(state: State<'_, AppState>, query: String) -> CmdResult<Vec<SearchHit>> {
    let env = DesktopChatEnv::new(&state);
    let logger = state.logger.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        search_workspace_excerpts(&env, &query, &logger)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;
    finish_chat_command(&state, res)
}

#[tauri::command]
async fn get_search_source(
    state: State<'_, AppState>,
    meeting_id: String,
    segment_id: String,
) -> CmdResult<MeetingDetailDto> {
    let env = DesktopChatEnv::new(&state);
    let response = tauri::async_runtime::spawn_blocking(move || {
        let scope = env.scope().ok_or(ChatError::PautaNotConnected)?;
        if env
            .pending_local_deletions()
            .map_err(ChatError::Sync)?
            .contains(&meeting_id)
        {
            return Err(ChatError::MeetingNotAvailable);
        }
        let source = SearchSourceRef { meeting_id, segment_id };
        let detail = env
            .sync
            .get_search_source(&scope.account, &scope.workspace_id, &source)
            .map_err(ChatError::Sync)?;
        if env.scope().as_ref() != Some(&scope) {
            return Err(ChatError::ScopeChanged);
        }
        Ok(detail)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;
    finish_chat_command(&state, response)
}

/// Pergunta explícita sobre uma seleção de reuniões do workspace ativo (Fatia 2). Mesmas
/// garantias de `ask_meeting_question`, sem gravar pergunta nem resposta no SQLite.
#[tauri::command]
async fn ask_meetings_question(
    state: State<'_, AppState>,
    meeting_ids: Vec<String>,
    question: String,
) -> CmdResult<MeetingAnswer> {
    let env = DesktopChatEnv::new(&state);
    let logger = state.logger.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        answer_meetings_question(&env, &meeting_ids, &question, &logger)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;
    finish_chat_command(&state, res)
}

#[tauri::command]
async fn revalidate_meeting_citation(
    state: State<'_, AppState>,
    meeting_id: String,
    segment_id: String,
) -> CmdResult<()> {
    let env = DesktopChatEnv::new(&state);
    tauri::async_runtime::spawn_blocking(move || {
        confirm_citation(
            &env,
            SearchSourceRef {
                meeting_id,
                segment_id,
            },
        )
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))??;
    Ok(())
}

#[tauri::command]
fn update_action_item(
    state: State<'_, AppState>,
    id: String,
    title: String,
    assignee: Option<String>,
    due_date: Option<String>,
    status: ActionItemStatus,
) -> CmdResult<()> {
    let mut s = state.storage();
    s.update_action_item(
        &id,
        &title,
        assignee.as_deref(),
        due_date.as_deref(),
        status,
    )?;
    // Enfileira upsert para sincronizar revisão humana se opt-in ativo.
    let meeting_id = s
        .list_meetings()?
        .into_iter()
        .find_map(|m| {
            s.latest_summary_version(&m.id)
                .ok()
                .flatten()
                .and_then(|v| v.action_items.iter().any(|a| a.id == id).then_some(m.id))
        });
    drop(s);
    if let Some(mid) = meeting_id {
        state.maybe_enqueue_upsert(&mid);
    }
    Ok(())
}

#[tauri::command]
fn update_decision_status(
    state: State<'_, AppState>,
    id: String,
    status: ActionItemStatus,
) -> CmdResult<()> {
    let mut s = state.storage();
    s.update_decision_status(&id, status)?;
    let meeting_id = s
        .list_meetings()?
        .into_iter()
        .find_map(|m| {
            s.latest_summary_version(&m.id)
                .ok()
                .flatten()
                .and_then(|v| v.decisions.iter().any(|d| d.id == id).then_some(m.id))
        });
    drop(s);
    if let Some(mid) = meeting_id {
        state.maybe_enqueue_upsert(&mid);
    }
    Ok(())
}

// ---------------------------------------------------------------------------
// Conta Pauta, Workspaces, Sincronização e Compartilhamento (Spec 005)

#[tauri::command]
fn pauta_get_account_status(state: State<'_, AppState>) -> CmdResult<PautaAccountStatus> {
    state.account_status()
}

#[tauri::command]
async fn pauta_register(
    state: State<'_, AppState>,
    api_base_url: String,
    name: String,
    email: String,
    mut password: String,
) -> CmdResult<AuthResult> {
    state.bump_scope();
    let sync = state.sync.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let out = sync.register(&api_base_url, &name, &email, &password);
        unsafe {
            for b in password.as_bytes_mut() {
                std::ptr::write_volatile(b, 0);
            }
        }
        password.clear();
        out
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))??;

    state.bump_scope();
    let mut s = state.storage();
    s.set_setting(SETTING_PAUTA_API_URL, &res.api_base_url)?;
    s.delete_setting(SETTING_PAUTA_SESSION_EXPIRED)?;
    Ok(res)
}

#[tauri::command]
async fn pauta_login(
    state: State<'_, AppState>,
    api_base_url: String,
    email: String,
    mut password: String,
) -> CmdResult<AuthResult> {
    state.bump_scope();
    let sync = state.sync.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        let out = sync.login(&api_base_url, &email, &password);
        unsafe {
            for b in password.as_bytes_mut() {
                std::ptr::write_volatile(b, 0);
            }
        }
        password.clear();
        out
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))??;

    state.bump_scope();
    let mut s = state.storage();
    s.set_setting(SETTING_PAUTA_API_URL, &res.api_base_url)?;
    s.delete_setting(SETTING_PAUTA_SESSION_EXPIRED)?;
    Ok(res)
}

#[tauri::command]
async fn pauta_logout(state: State<'_, AppState>) -> CmdResult<()> {
    state.bump_scope();
    // Primeiro purga cópias remote_readonly e limpa preferências de workspace atomicamente
    // numa única transação SQLite: se falhar antes do commit, nenhum estado parcial é persistido
    // e a sessão remota permanece intacta.
    {
        let mut s = state.storage();
        s.apply_workspace_change_and_purge(
            &[],
            &[
                SETTING_PAUTA_WORKSPACE_ID,
                SETTING_PAUTA_WORKSPACE_NAME,
                SETTING_PAUTA_WORKSPACE_ROLE,
                SETTING_PAUTA_SESSION_EXPIRED,
            ],
            None,
        )?;
    }

    let sync = state.sync.clone();
    let res = tauri::async_runtime::spawn_blocking(move || sync.logout())
        .await
        .map_err(|_| CommandError::new("internal", "falha interna"));
    state.bump_scope();
    res??;
    Ok(())
}

#[tauri::command]
async fn pauta_list_workspaces(state: State<'_, AppState>) -> CmdResult<Vec<WorkspaceSummary>> {
    let sync = state.sync.clone();
    let res = tauri::async_runtime::spawn_blocking(move || sync.list_workspaces())
        .await
        .map_err(|_| CommandError::new("internal", "falha interna"))?;
    match res {
        Ok(list) => Ok(list),
        Err(SyncError::SessionExpired) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
async fn pauta_create_workspace(
    state: State<'_, AppState>,
    name: String,
    slug: String,
) -> CmdResult<WorkspaceSummary> {
    let sync = state.sync.clone();
    let res = tauri::async_runtime::spawn_blocking(move || sync.create_workspace(&name, &slug))
        .await
        .map_err(|_| CommandError::new("internal", "falha interna"))?;
    match res {
        Ok(ws) => {
            state.bump_scope();
            let mut s = state.storage();
            s.apply_workspace_change_and_purge(
                &[
                    (SETTING_PAUTA_WORKSPACE_ID, &ws.id),
                    (SETTING_PAUTA_WORKSPACE_NAME, &ws.name),
                    (SETTING_PAUTA_WORKSPACE_ROLE, &ws.role),
                ],
                &[],
                Some(&ws.id),
            )?;
            Ok(ws)
        }
        Err(SyncError::SessionExpired) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
async fn pauta_select_workspace(
    state: State<'_, AppState>,
    workspace_id: Option<String>,
) -> CmdResult<Option<WorkspaceSummary>> {
    let target_id = workspace_id
        .map(|s| s.trim().to_owned())
        .filter(|s| !s.is_empty());
    state.bump_scope();

    let Some(ws_id) = target_id else {
        // Retorna explicitamente ao modo 100% local (sem workspace ativo) e purga cópias remotas
        // na mesma transação SQLite.
        let mut s = state.storage();
        s.apply_workspace_change_and_purge(
            &[],
            &[
                SETTING_PAUTA_WORKSPACE_ID,
                SETTING_PAUTA_WORKSPACE_NAME,
                SETTING_PAUTA_WORKSPACE_ROLE,
            ],
            None,
        )?;
        return Ok(None);
    };

    let sync = state.sync.clone();
    let list = tauri::async_runtime::spawn_blocking(move || sync.list_workspaces())
        .await
        .map_err(|_| CommandError::new("internal", "falha interna"))??;
    let ws = list
        .into_iter()
        .find(|w| w.id == ws_id)
        .ok_or_else(|| CommandError::new("not_found", "Workspace não encontrado."))?;
    state.bump_scope();
    let mut s = state.storage();
    // Atualiza o workspace ativo e remove cópias remote_readonly de outro workspace atomicamente.
    s.apply_workspace_change_and_purge(
        &[
            (SETTING_PAUTA_WORKSPACE_ID, &ws.id),
            (SETTING_PAUTA_WORKSPACE_NAME, &ws.name),
            (SETTING_PAUTA_WORKSPACE_ROLE, &ws.role),
        ],
        &[],
        Some(&ws.id),
    )?;
    Ok(Some(ws))
}

#[tauri::command]
async fn pauta_list_workspace_members(
    state: State<'_, AppState>,
    workspace_id: String,
) -> CmdResult<Vec<WorkspaceMemberDto>> {
    let sync = state.sync.clone();
    let res =
        tauri::async_runtime::spawn_blocking(move || sync.list_workspace_members(&workspace_id))
            .await
            .map_err(|_| CommandError::new("internal", "falha interna"))?;
    match res {
        Ok(members) => Ok(members),
        Err(SyncError::SessionExpired) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
async fn pauta_add_workspace_member(
    state: State<'_, AppState>,
    workspace_id: String,
    email: String,
    role: String,
) -> CmdResult<WorkspaceMemberDto> {
    let sync = state.sync.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        sync.add_workspace_member(&workspace_id, &email, &role)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;
    match res {
        Ok(member) => Ok(member),
        Err(SyncError::SessionExpired) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
async fn pauta_sync_now(state: State<'_, AppState>) -> CmdResult<SyncReport> {
    let active_ws = state
        .storage()
        .get_setting(SETTING_PAUTA_WORKSPACE_ID)?;
    let sync = state.sync.clone();
    let storage = state.storage.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        sync.sync_now(&storage, active_ws.as_deref())
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;

    match res {
        Ok(report) => {
            if report.purged_revoked > 0 || report.purged_deleted > 0 {
                state.bump_scope();
            }
            if report.connected {
                let mut s = state.storage();
                let _ = s.set_setting(SETTING_PAUTA_LAST_SYNCED_AT, &iso8601_utc(now_ms()));
                let _ = s.delete_setting(SETTING_PAUTA_SESSION_EXPIRED);
            }
            Ok(report)
        }
        Err(SyncError::SessionExpired) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(SyncError::WorkspaceAccessRevoked) => {
            state.bump_scope();
            let mut s = state.storage();
            let _ = s.delete_setting(SETTING_PAUTA_WORKSPACE_ID);
            let _ = s.delete_setting(SETTING_PAUTA_WORKSPACE_NAME);
            let _ = s.delete_setting(SETTING_PAUTA_WORKSPACE_ROLE);
            Err(SyncError::WorkspaceAccessRevoked.into())
        }
        Err(err) => Err(err.into()),
    }
}

#[tauri::command]
async fn pauta_update_meeting_sharing(
    state: State<'_, AppState>,
    meeting_id: String,
    visibility: MeetingVisibility,
    shared_with_user_ids: Vec<String>,
) -> CmdResult<SharingUpdateResult> {
    let sync = state.sync.clone();
    let storage = state.storage.clone();
    let res = tauri::async_runtime::spawn_blocking(move || {
        sync.update_meeting_sharing(&storage, &meeting_id, visibility, &shared_with_user_ids)
    })
    .await
    .map_err(|_| CommandError::new("internal", "falha interna"))?;

    match res {
        Ok(updated) => Ok(updated),
        Err(SyncError::SessionExpired) => {
            state.bump_scope();
            let _ = state
                .storage()
                .set_setting(SETTING_PAUTA_SESSION_EXPIRED, "true");
            Err(SyncError::SessionExpired.into())
        }
        Err(err) => Err(err.into()),
    }
}

// ---------------------------------------------------------------------------
// Janelas

#[tauri::command]
fn show_pill(app: AppHandle) {
    set_pill_visible(&app, true);
}

#[tauri::command]
fn hide_pill(app: AppHandle) {
    set_pill_visible(&app, false);
}

/// Traz a janela principal para a frente (botão "Abrir janela" da pill).
#[tauri::command]
fn focus_main(app: AppHandle) {
    if let Some(w) = app.get_webview_window("main") {
        let _ = w.unminimize();
        let _ = w.show();
        let _ = w.set_focus();
    }
}

pub fn run() {
    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    tauri::Builder::default()
        .on_window_event(|window, event| {
            if window.label() == "main" && matches!(event, tauri::WindowEvent::Destroyed) {
                window.app_handle().exit(0);
            }
        })
        .setup(|app| {
            let state = AppState::init(app.handle())?;
            app.manage(state);
            Ok(())
        })
        .invoke_handler(tauri::generate_handler![
            get_app_status,
            accept_consent,
            list_microphones,
            measure_microphone_level,
            set_microphone,
            set_transcription_mode,
            set_stt_provider,
            set_deepgram_region,
            set_deepgram_diarize,
            set_deepgram_api_key,
            delete_deepgram_api_key,
            get_model_status,
            verify_model,
            start_model_download,
            cancel_model_download,
            start_recording,
            pause_recording,
            resume_recording,
            recording_elapsed_ms,
            stop_recording,
            retry_meeting,
            list_meetings,
            get_meeting,
            rename_meeting,
            delete_meeting,
            get_codex_status,
            start_codex_login,
            disconnect_codex,
            save_meeting_notes,
            list_summary_templates,
            save_custom_template,
            generate_meeting_summary,
            ask_meeting_question,
            ask_meetings_question,
            search_workspace,
            get_search_source,
            revalidate_meeting_citation,
            update_action_item,
            update_decision_status,
            pauta_get_account_status,
            pauta_automation_request,
            pauta_register,
            pauta_login,
            pauta_logout,
            pauta_list_workspaces,
            pauta_create_workspace,
            pauta_select_workspace,
            pauta_list_workspace_members,
            pauta_add_workspace_member,
            pauta_sync_now,
            pauta_update_meeting_sharing,
            show_pill,
            hide_pill,
            focus_main,
        ])
        .run(tauri::generate_context!())
        .expect("falha ao iniciar o Pauta");
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::capture::temp::TempAudio;
    use crate::logging::{LogSink, Logger};
    use crate::state::TranscriptionMode;
    use std::fs::OpenOptions;
    use std::os::windows::fs::OpenOptionsExt;

    struct NoopSink;
    impl LogSink for NoopSink {
        fn write_line(&self, _line: &str) {}
    }

    fn test_logger() -> Logger {
        Logger::new(Arc::new(NoopSink))
    }

    fn make_failed_meeting(storage: &mut Storage, stage: FailureStage) -> String {
        let m = storage
            .create_meeting("Teste retry", TranscriptionMode::Live)
            .expect("create_meeting");
        storage
            .apply_event(&m.id, MeetingEvent::Start)
            .expect("start");
        storage
            .apply_event(&m.id, MeetingEvent::Finish)
            .expect("finish");
        storage
            .apply_event(&m.id, MeetingEvent::Fail(stage))
            .expect("fail");
        m.id
    }

    #[test]
    fn retry_de_persistence_e_recusado_e_mantem_reuniao_em_failed() {
        let dir = tempfile::tempdir().expect("tempdir");
        let mut storage = Storage::open(&dir.path().join("db.sqlite")).expect("open");
        let logger = test_logger();
        let id = make_failed_meeting(&mut storage, FailureStage::Persistence);

        let err = retry_finalization_or_persistence(
            &mut storage,
            dir.path(),
            &logger,
            &id,
            FailureStage::Persistence,
        )
        .expect_err("retry de persistence deve ser recusado");
        assert_eq!(err.code, "persistence_unrecoverable");

        let after = storage.meeting(&id).expect("meeting").expect("exists");
        assert_eq!(after.status, MeetingStatus::Failed);
        assert_eq!(after.failed_stage, Some(FailureStage::Persistence));
    }

    #[test]
    fn retry_de_finalization_falha_se_audio_temporario_permanecer_preso_no_disco() {
        let dir = tempfile::tempdir().expect("tempdir");
        let temp_root = dir.path().join("temp");
        let mut storage = Storage::open(&dir.path().join("db.sqlite")).expect("open");
        let logger = test_logger();
        let id = make_failed_meeting(&mut storage, FailureStage::Finalization);

        let mut temp_audio = TempAudio::create(&temp_root, &id).expect("create temp");
        temp_audio
            .append(AudioSource::Microphone, &[0.1, -0.1, 0.2])
            .expect("append");
        let locked_file = temp_root.join(&id).join("microphone.f32");
        let _lock = OpenOptions::new()
            .read(true)
            .share_mode(0)
            .open(&locked_file)
            .expect("lock file");

        let err = retry_finalization_or_persistence(
            &mut storage,
            &temp_root,
            &logger,
            &id,
            FailureStage::Finalization,
        )
        .expect_err("retry deve falhar enquanto o áudio estiver travado");
        assert_eq!(err.code, "temp_not_discarded");

        let after = storage.meeting(&id).expect("meeting").expect("exists");
        assert_eq!(after.status, MeetingStatus::Failed);
        assert_eq!(after.failed_stage, Some(FailureStage::Finalization));

        drop(_lock);
        temp_audio.discard().expect("cleanup");
    }

    #[test]
    fn retry_de_finalization_conclui_quando_audio_temporario_e_removido() {
        let dir = tempfile::tempdir().expect("tempdir");
        let temp_root = dir.path().join("temp");
        let mut storage = Storage::open(&dir.path().join("db.sqlite")).expect("open");
        let logger = test_logger();
        let id = make_failed_meeting(&mut storage, FailureStage::Finalization);

        let temp_audio = TempAudio::create(&temp_root, &id).expect("create temp");
        temp_audio
            .append(AudioSource::Microphone, &[0.1, -0.1])
            .expect("append");
        // Simula áudio sobrando em disco (sem Drop limpando antes do retry):
        let _ = std::mem::ManuallyDrop::new(temp_audio);
        assert!(temp_root.join(&id).exists());

        let done = retry_finalization_or_persistence(
            &mut storage,
            &temp_root,
            &logger,
            &id,
            FailureStage::Finalization,
        )
        .expect("retry deve apagar áudio e concluir");
        assert_eq!(done.status, MeetingStatus::Transcribed);
        assert!(!temp_root.join(&id).exists());
    }
}
