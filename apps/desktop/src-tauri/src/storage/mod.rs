//! Persistência local em SQLite (R3.1–R3.5).
//!
//! - Migrations idempotentes por `PRAGMA user_version`.
//! - Toda mudança de status passa pela máquina de estados (INV-06): uma transição
//!   inválida nunca chega ao banco.
//! - Segmentos e lacunas são gravados assim que ficam prontos; uma queda no meio da
//!   gravação não perde o que já foi salvo, e `recover_interrupted` marca a reunião
//!   como falha recuperável na inicialização.
//! - Excluir remove a reunião, os segmentos e as lacunas (cascata) com
//!   `secure_delete`, para o texto apagado não sobrar nas páginas livres do arquivo.

use std::collections::HashSet;
use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::{Deserialize, Serialize};

use crate::ai::{
    ActionItemStatus, MeetingSummaryOutput, SummaryActionItem, SummaryDecision, SummaryTemplate,
    SummaryTemplateKind, SummaryVersion, is_valid_iso_date,
};
use crate::capture::{AudioSource, CaptureGap, CaptureGapKind};
use crate::state::{
    FailureStage, InvalidTransition, MeetingEvent, MeetingState, MeetingStatus, TranscriptionMode,
};
use crate::stt::{SttProvider, TranscriptSegment};

#[derive(Debug, thiserror::Error)]
pub enum StorageError {
    #[error("reunião não encontrada")]
    NotFound,
    #[error("reunião compartilhada em modo somente leitura")]
    ReadOnly,
    #[error("segmento com início depois do fim")]
    InvalidSegment,
    #[error(transparent)]
    InvalidTransition(#[from] InvalidTransition),
    #[error("valor inválido no banco local")]
    Corrupt,
    #[error("erro no banco local")]
    Sqlite(#[from] rusqlite::Error),
}

impl StorageError {
    pub fn code(&self) -> &'static str {
        match self {
            StorageError::NotFound => "not_found",
            StorageError::ReadOnly => "readonly_meeting",
            StorageError::InvalidSegment => "invalid_segment",
            StorageError::InvalidTransition(_) => "invalid_transition",
            StorageError::Corrupt => "corrupt",
            StorageError::Sqlite(_) => "sqlite_error",
        }
    }
}

type Result<T> = std::result::Result<T, StorageError>;

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingVisibility {
    Private,
    Shared,
    Workspace,
}

impl MeetingVisibility {
    pub fn as_str(self) -> &'static str {
        match self {
            MeetingVisibility::Private => "private",
            MeetingVisibility::Shared => "shared",
            MeetingVisibility::Workspace => "workspace",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "private" => Some(MeetingVisibility::Private),
            "shared" => Some(MeetingVisibility::Shared),
            "workspace" => Some(MeetingVisibility::Workspace),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum SyncOperation {
    UpsertMeeting,
    DeleteMeeting,
}

impl SyncOperation {
    pub fn as_str(self) -> &'static str {
        match self {
            SyncOperation::UpsertMeeting => "upsert_meeting",
            SyncOperation::DeleteMeeting => "delete_meeting",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "upsert_meeting" => Some(SyncOperation::UpsertMeeting),
            "delete_meeting" => Some(SyncOperation::DeleteMeeting),
            _ => None,
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SyncQueueItem {
    pub id: i64,
    pub meeting_id: String,
    pub operation: SyncOperation,
    pub attempts: u64,
    pub last_error: Option<String>,
    pub created_at_ms: u64,
    pub updated_at_ms: u64,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct RemoteMeetingSnapshot {
    pub id: String,
    pub workspace_id: String,
    pub owner_id: String,
    pub title: String,
    pub visibility: MeetingVisibility,
    pub stt_provider: SttProvider,
    pub status: MeetingStatus,
    pub failed_stage: Option<FailureStage>,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
    pub duration_ms: u64,
    pub billable_duration_ms: u64,
    pub interrupted: bool,
    pub sync_revision: u64,
    pub segments: Vec<TranscriptSegment>,
    pub gaps: Vec<CaptureGap>,
    pub note: Option<(String, u64)>,
    pub latest_summary: Option<(SummaryVersion, u64)>,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Meeting {
    pub id: String,
    pub title: String,
    pub status: MeetingStatus,
    pub failed_stage: Option<FailureStage>,
    pub mode: TranscriptionMode,
    pub stt_provider: SttProvider,
    pub billable_duration_ms: u64,
    pub started_at_ms: u64,
    pub ended_at_ms: Option<u64>,
    pub duration_ms: u64,
    /// O app caiu durante a gravação/finalização (UI: "Interrompida").
    pub interrupted: bool,
    pub gap_count: u64,
    pub segment_count: u64,
    pub workspace_id: Option<String>,
    pub visibility: MeetingVisibility,
    pub owner_id: Option<String>,
    pub sync_revision: u64,
    pub synced_at_ms: Option<u64>,
    pub remote_readonly: bool,
    pub sync_conflict: Option<String>,
}

/// Formato enviado à UI (`Meeting` de `@pauta/shared` mais os extras do desktop).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDto {
    pub id: String,
    pub title: String,
    pub status: MeetingStatus,
    pub failed_stage: Option<FailureStage>,
    pub mode: TranscriptionMode,
    pub stt_provider: SttProvider,
    pub billable_duration_ms: u64,
    pub started_at: String,
    pub ended_at: Option<String>,
    pub duration_ms: u64,
    pub interrupted: bool,
    pub gap_count: u64,
    pub segment_count: u64,
    pub workspace_id: Option<String>,
    pub visibility: MeetingVisibility,
    pub owner_id: Option<String>,
    pub sync_revision: u64,
    pub synced_at: Option<String>,
    pub remote_readonly: bool,
    pub sync_conflict: Option<String>,
}

impl From<&Meeting> for MeetingDto {
    fn from(m: &Meeting) -> Self {
        Self {
            id: m.id.clone(),
            title: m.title.clone(),
            status: m.status,
            failed_stage: m.failed_stage,
            mode: m.mode,
            stt_provider: m.stt_provider,
            billable_duration_ms: m.billable_duration_ms,
            started_at: iso8601_utc(m.started_at_ms),
            ended_at: m.ended_at_ms.map(iso8601_utc),
            duration_ms: m.duration_ms,
            interrupted: m.interrupted,
            gap_count: m.gap_count,
            segment_count: m.segment_count,
            workspace_id: m.workspace_id.clone(),
            visibility: m.visibility,
            owner_id: m.owner_id.clone(),
            sync_revision: m.sync_revision,
            synced_at: m.synced_at_ms.map(iso8601_utc),
            remote_readonly: m.remote_readonly,
            sync_conflict: m.sync_conflict.clone(),
        }
    }
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct MeetingDetail {
    pub meeting: Meeting,
    /// Em ordem de início (e fonte, no empate).
    pub segments: Vec<TranscriptSegment>,
    pub gaps: Vec<CaptureGap>,
    pub notes: String,
    pub latest_summary: Option<SummaryVersion>,
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetailDto {
    pub meeting: MeetingDto,
    pub segments: Vec<TranscriptSegment>,
    pub gaps: Vec<CaptureGap>,
    pub notes: String,
    pub latest_summary: Option<SummaryVersion>,
}

impl From<&MeetingDetail> for MeetingDetailDto {
    fn from(d: &MeetingDetail) -> Self {
        Self {
            meeting: (&d.meeting).into(),
            segments: d.segments.clone(),
            gaps: d.gaps.clone(),
            notes: d.notes.clone(),
            latest_summary: d.latest_summary.clone(),
        }
    }
}

pub fn now_ms() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .map(|d| d.as_millis() as u64)
        .unwrap_or(0)
}

/// Milissegundos desde a época Unix em ISO 8601 UTC (`2023-11-14T22:13:20.123Z`).
pub fn iso8601_utc(ms: u64) -> String {
    let secs = ms / 1000;
    let days = (secs / 86_400) as i64;
    let rem = secs % 86_400;
    // Algoritmo civil_from_days (Howard Hinnant).
    let z = days + 719_468;
    let era = z.div_euclid(146_097);
    let doe = z.rem_euclid(146_097);
    let yoe = (doe - doe / 1_460 + doe / 36_524 - doe / 146_096) / 365;
    let doy = doe - (365 * yoe + yoe / 4 - yoe / 100);
    let mp = (5 * doy + 2) / 153;
    let d = doy - (153 * mp + 2) / 5 + 1;
    let m = if mp < 10 { mp + 3 } else { mp - 9 };
    let y = yoe + era * 400 + i64::from(m <= 2);
    format!(
        "{y:04}-{m:02}-{d:02}T{:02}:{:02}:{:02}.{:03}Z",
        rem / 3_600,
        (rem % 3_600) / 60,
        rem % 60,
        ms % 1000
    )
}

/// Converte ISO 8601 UTC (`YYYY-MM-DDTHH:MM:SS(.sss)?Z`) para milissegundos Unix.
pub fn parse_iso8601_utc_ms(raw: &str) -> Option<u64> {
    let s = raw.trim().strip_suffix('Z')?;
    let (date_part, time_part) = s.split_once('T')?;
    let mut d_it = date_part.split('-');
    let y: i64 = d_it.next()?.parse().ok()?;
    let m: i64 = d_it.next()?.parse().ok()?;
    let d: i64 = d_it.next()?.parse().ok()?;
    if d_it.next().is_some() || !(1..=12).contains(&m) || !(1..=31).contains(&d) {
        return None;
    }
    let (hms, frac) = match time_part.split_once('.') {
        Some((h, f)) => (h, Some(f)),
        None => (time_part, None),
    };
    let mut t_it = hms.split(':');
    let hh: u64 = t_it.next()?.parse().ok()?;
    let mm: u64 = t_it.next()?.parse().ok()?;
    let ss: u64 = t_it.next()?.parse().ok()?;
    if t_it.next().is_some() || hh > 23 || mm > 59 || ss > 59 {
        return None;
    }
    let ms: u64 = match frac {
        None => 0,
        Some(f) if !f.is_empty() && f.bytes().all(|b| b.is_ascii_digit()) => {
            let mut digits = f.chars().take(3).collect::<String>();
            while digits.len() < 3 {
                digits.push('0');
            }
            digits.parse().ok()?
        }
        Some(_) => return None,
    };
    // Algoritmo days_from_civil (Howard Hinnant).
    let y_adj = y - i64::from(m <= 2);
    let era = y_adj.div_euclid(400);
    let yoe = y_adj - era * 400;
    let doy = (153 * (m + if m > 2 { -3 } else { 9 }) + 2) / 5 + d - 1;
    let doe = yoe * 365 + yoe / 4 - yoe / 100 + doy;
    let days = era * 146_097 + doe - 719_468;
    if days < 0 {
        return None;
    }
    let total_secs = (days as u64).checked_mul(86_400)? + hh * 3_600 + mm * 60 + ss;
    total_secs.checked_mul(1_000)?.checked_add(ms)
}

/// Cada item é uma migration; a posição + 1 é a versão. Nunca editar uma já publicada.
const MIGRATIONS: &[&str] = &[
    r#"
CREATE TABLE meetings (
    id            TEXT PRIMARY KEY NOT NULL,
    title         TEXT NOT NULL DEFAULT '',
    status        TEXT NOT NULL CHECK (status IN ('draft','recording','paused','finalizing','transcribed','failed')),
    failed_stage  TEXT CHECK (failed_stage IN ('capture','transcription','finalization','persistence')),
    mode          TEXT NOT NULL CHECK (mode IN ('live','post-meeting')),
    started_at_ms INTEGER NOT NULL,
    ended_at_ms   INTEGER,
    duration_ms   INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    interrupted   INTEGER NOT NULL DEFAULT 0,
    updated_at_ms INTEGER NOT NULL,
    CHECK ((status = 'failed') = (failed_stage IS NOT NULL))
);
CREATE INDEX meetings_started_at ON meetings (started_at_ms DESC, id DESC);

CREATE TABLE transcript_segments (
    id         TEXT PRIMARY KEY NOT NULL,
    meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    source     TEXT NOT NULL CHECK (source IN ('microphone','system')),
    start_ms   INTEGER NOT NULL CHECK (start_ms >= 0),
    end_ms     INTEGER NOT NULL,
    text       TEXT NOT NULL,
    CHECK (start_ms <= end_ms)
);
CREATE INDEX transcript_segments_meeting ON transcript_segments (meeting_id, start_ms);

CREATE TABLE capture_gaps (
    id          TEXT PRIMARY KEY NOT NULL,
    meeting_id  TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('discontinuity','timestamp_error','device_change','stream_drop')),
    source      TEXT NOT NULL CHECK (source IN ('microphone','system')),
    start_ms    INTEGER NOT NULL CHECK (start_ms >= 0),
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    reason      TEXT NOT NULL
);
CREATE INDEX capture_gaps_meeting ON capture_gaps (meeting_id, start_ms);

CREATE TABLE app_settings (
    key   TEXT PRIMARY KEY NOT NULL,
    value TEXT NOT NULL
);
"#,
    r#"
ALTER TABLE meetings ADD COLUMN stt_provider TEXT NOT NULL DEFAULT 'local_whisper'
    CHECK (stt_provider IN ('local_whisper','deepgram'));
ALTER TABLE meetings ADD COLUMN billable_duration_ms INTEGER NOT NULL DEFAULT 0
    CHECK (billable_duration_ms >= 0);
ALTER TABLE transcript_segments ADD COLUMN speaker_id TEXT;

CREATE TABLE capture_gaps_v2 (
    id          TEXT PRIMARY KEY NOT NULL,
    meeting_id  TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    kind        TEXT NOT NULL CHECK (kind IN ('discontinuity','timestamp_error','device_change','stream_drop','network_drop')),
    source      TEXT NOT NULL CHECK (source IN ('microphone','system')),
    start_ms    INTEGER NOT NULL CHECK (start_ms >= 0),
    duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
    reason      TEXT NOT NULL
);
INSERT INTO capture_gaps_v2 (id, meeting_id, kind, source, start_ms, duration_ms, reason)
    SELECT id, meeting_id, kind, source, start_ms, duration_ms, reason FROM capture_gaps;
DROP TABLE capture_gaps;
ALTER TABLE capture_gaps_v2 RENAME TO capture_gaps;
CREATE INDEX capture_gaps_meeting ON capture_gaps (meeting_id, start_ms);
"#,
    r#"
CREATE TABLE meetings_v3 (
    id                   TEXT PRIMARY KEY NOT NULL,
    title                TEXT NOT NULL DEFAULT '',
    status               TEXT NOT NULL CHECK (status IN ('draft','recording','paused','finalizing','transcribed','processing','ready','failed')),
    failed_stage         TEXT CHECK (failed_stage IN ('capture','transcription','finalization','persistence','ai_processing')),
    mode                 TEXT NOT NULL CHECK (mode IN ('live','post-meeting')),
    stt_provider         TEXT NOT NULL DEFAULT 'local_whisper' CHECK (stt_provider IN ('local_whisper','deepgram')),
    billable_duration_ms INTEGER NOT NULL DEFAULT 0 CHECK (billable_duration_ms >= 0),
    started_at_ms        INTEGER NOT NULL,
    ended_at_ms          INTEGER,
    duration_ms          INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
    interrupted          INTEGER NOT NULL DEFAULT 0,
    updated_at_ms        INTEGER NOT NULL,
    CHECK ((status = 'failed') = (failed_stage IS NOT NULL))
);
INSERT INTO meetings_v3 (id, title, status, failed_stage, mode, stt_provider, billable_duration_ms, started_at_ms, ended_at_ms, duration_ms, interrupted, updated_at_ms)
    SELECT id, title, status, failed_stage, mode, stt_provider, billable_duration_ms, started_at_ms, ended_at_ms, duration_ms, interrupted, updated_at_ms FROM meetings;
DROP TABLE meetings;
ALTER TABLE meetings_v3 RENAME TO meetings;
CREATE INDEX meetings_started_at ON meetings (started_at_ms DESC, id DESC);

CREATE TABLE meeting_notes (
    meeting_id    TEXT PRIMARY KEY NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    content       TEXT NOT NULL DEFAULT '',
    updated_at_ms INTEGER NOT NULL
);

CREATE TABLE summary_templates (
    id            TEXT PRIMARY KEY NOT NULL,
    kind          TEXT NOT NULL CHECK (kind IN ('technical','commercial','management','custom')),
    name          TEXT NOT NULL,
    instructions  TEXT NOT NULL,
    updated_at_ms INTEGER NOT NULL
);

INSERT OR IGNORE INTO summary_templates (id, kind, name, instructions, updated_at_ms) VALUES
    ('tpl-technical', 'technical', 'Técnica', 'Priorize decisões de arquitetura, débitos técnicos, bugs, bloqueios, responsáveis e prazos combinados explicitamente.', 0),
    ('tpl-commercial', 'commercial', 'Comercial', 'Priorize necessidades do cliente, objeções, condições acordadas, próximos passos comerciais e responsáveis explícitos.', 0),
    ('tpl-management', 'management', 'Gestão', 'Priorize alinhamentos de equipe, prioridades, riscos, dependências, decisões confirmadas e entregas com dono explícito.', 0);

CREATE TABLE summary_versions (
    id                  TEXT PRIMARY KEY NOT NULL,
    meeting_id          TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    template_id         TEXT NOT NULL,
    summary             TEXT NOT NULL,
    open_questions_json TEXT NOT NULL,
    topics_json         TEXT NOT NULL,
    created_at_ms       INTEGER NOT NULL
);
CREATE INDEX summary_versions_meeting ON summary_versions (meeting_id, created_at_ms DESC);

CREATE TABLE summary_decisions (
    id               TEXT PRIMARY KEY NOT NULL,
    version_id       TEXT NOT NULL REFERENCES summary_versions (id) ON DELETE CASCADE,
    meeting_id       TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    text             TEXT NOT NULL,
    segment_ids_json TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','confirmed','dismissed'))
);
CREATE INDEX summary_decisions_version ON summary_decisions (version_id);

CREATE TABLE summary_action_items (
    id               TEXT PRIMARY KEY NOT NULL,
    version_id       TEXT NOT NULL REFERENCES summary_versions (id) ON DELETE CASCADE,
    meeting_id       TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
    title            TEXT NOT NULL,
    assignee         TEXT,
    due_date         TEXT,
    segment_ids_json TEXT NOT NULL,
    status           TEXT NOT NULL DEFAULT 'pending_review' CHECK (status IN ('pending_review','confirmed','dismissed'))
);
CREATE INDEX summary_action_items_version ON summary_action_items (version_id);
"#,
    r#"
ALTER TABLE meetings ADD COLUMN workspace_id TEXT;
ALTER TABLE meetings ADD COLUMN visibility TEXT NOT NULL DEFAULT 'private'
    CHECK (visibility IN ('private','shared','workspace'));
ALTER TABLE meetings ADD COLUMN owner_id TEXT;
ALTER TABLE meetings ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0 CHECK (sync_revision >= 0);
ALTER TABLE meetings ADD COLUMN synced_at_ms INTEGER;
ALTER TABLE meetings ADD COLUMN remote_readonly INTEGER NOT NULL DEFAULT 0;
ALTER TABLE meetings ADD COLUMN sync_conflict TEXT;

ALTER TABLE meeting_notes ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0 CHECK (sync_revision >= 0);
ALTER TABLE summary_versions ADD COLUMN sync_revision INTEGER NOT NULL DEFAULT 0 CHECK (sync_revision >= 0);

CREATE TABLE sync_queue (
    id            INTEGER PRIMARY KEY AUTOINCREMENT,
    meeting_id    TEXT NOT NULL,
    operation     TEXT NOT NULL CHECK (operation IN ('upsert_meeting','delete_meeting')),
    attempts      INTEGER NOT NULL DEFAULT 0 CHECK (attempts >= 0),
    last_error    TEXT,
    created_at_ms INTEGER NOT NULL,
    updated_at_ms INTEGER NOT NULL
);
CREATE INDEX sync_queue_meeting ON sync_queue (meeting_id, id ASC);
"#,
];

const MEETING_COLUMNS: &str = "m.id, m.title, m.status, m.failed_stage, m.mode, m.stt_provider, m.billable_duration_ms, \
     m.started_at_ms, m.ended_at_ms, m.duration_ms, m.interrupted, \
     (SELECT COUNT(*) FROM capture_gaps g WHERE g.meeting_id = m.id), \
     (SELECT COUNT(*) FROM transcript_segments s WHERE s.meeting_id = m.id), \
     m.workspace_id, m.visibility, m.owner_id, m.sync_revision, m.synced_at_ms, m.remote_readonly, m.sync_conflict";

fn meeting_from_row(r: &Row<'_>) -> rusqlite::Result<std::result::Result<Meeting, StorageError>> {
    let status: String = r.get(2)?;
    let stage: Option<String> = r.get(3)?;
    let mode: String = r.get(4)?;
    let provider: String = r.get(5)?;
    let visibility: String = r.get(14)?;
    let parsed = (|| {
        Some(Meeting {
            id: r.get(0).ok()?,
            title: r.get(1).ok()?,
            status: MeetingStatus::parse(&status)?,
            failed_stage: match stage {
                Some(s) => Some(FailureStage::parse(&s)?),
                None => None,
            },
            mode: TranscriptionMode::parse(&mode)?,
            stt_provider: SttProvider::parse(&provider)?,
            billable_duration_ms: r.get::<_, i64>(6).ok()? as u64,
            started_at_ms: r.get::<_, i64>(7).ok()? as u64,
            ended_at_ms: r.get::<_, Option<i64>>(8).ok()?.map(|v| v as u64),
            duration_ms: r.get::<_, i64>(9).ok()? as u64,
            interrupted: r.get::<_, i64>(10).ok()? != 0,
            gap_count: r.get::<_, i64>(11).ok()? as u64,
            segment_count: r.get::<_, i64>(12).ok()? as u64,
            workspace_id: r.get(13).ok()?,
            visibility: MeetingVisibility::parse(&visibility)?,
            owner_id: r.get(15).ok()?,
            sync_revision: r.get::<_, i64>(16).ok()? as u64,
            synced_at_ms: r.get::<_, Option<i64>>(17).ok()?.map(|v| v as u64),
            remote_readonly: r.get::<_, i64>(18).ok()? != 0,
            sync_conflict: r.get(19).ok()?,
        })
    })();
    Ok(parsed.ok_or(StorageError::Corrupt))
}

pub struct Storage {
    conn: Connection,
}

impl Storage {
    pub fn open(path: &Path) -> Result<Self> {
        if let Some(dir) = path.parent() {
            let _ = std::fs::create_dir_all(dir);
        }
        Self::init(Connection::open(path)?)
    }

    pub fn open_in_memory() -> Result<Self> {
        Self::init(Connection::open_in_memory()?)
    }

    fn init(conn: Connection) -> Result<Self> {
        conn.pragma_update(None, "foreign_keys", "ON")?;
        conn.pragma_update(None, "secure_delete", "ON")?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        conn.pragma_update(None, "synchronous", "NORMAL")?;
        conn.busy_timeout(std::time::Duration::from_secs(5))?;
        let mut s = Self { conn };
        s.migrate()?;
        Ok(s)
    }

    fn migrate(&mut self) -> Result<()> {
        let current = self.schema_version()?;
        for (i, sql) in MIGRATIONS.iter().enumerate() {
            let version = i as i64 + 1;
            if version <= current {
                continue;
            }
            if version == 3 {
                // Procedimento oficial do SQLite para recriar tabela-pai preservando FKs.
                self.conn.pragma_update(None, "foreign_keys", "OFF")?;
            }
            let tx_res: Result<()> = (|| {
                let tx = self.conn.transaction()?;
                tx.execute_batch(sql)?;
                tx.pragma_update(None, "user_version", version)?;
                tx.commit()?;
                Ok(())
            })();
            if version == 3 {
                self.conn.pragma_update(None, "foreign_keys", "ON")?;
            }
            tx_res?;
        }
        Ok(())
    }

    pub fn schema_version(&self) -> Result<i64> {
        Ok(self
            .conn
            .query_row("PRAGMA user_version", [], |r| r.get(0))?)
    }

    pub fn create_meeting(&mut self, title: &str, mode: TranscriptionMode) -> Result<Meeting> {
        self.create_meeting_with_provider(title, mode, SttProvider::LocalWhisper)
    }

    pub fn create_meeting_with_provider(
        &mut self,
        title: &str,
        mode: TranscriptionMode,
        stt_provider: SttProvider,
    ) -> Result<Meeting> {
        let id = uuid::Uuid::now_v7().to_string();
        let now = now_ms() as i64;
        self.conn.execute(
            "INSERT INTO meetings (id, title, status, mode, stt_provider, started_at_ms, updated_at_ms) \
             VALUES (?1, ?2, 'draft', ?3, ?4, ?5, ?5)",
            params![id, title.trim(), mode.as_str(), stt_provider.as_str(), now],
        )?;
        self.meeting(&id)?.ok_or(StorageError::NotFound)
    }

    pub fn meeting(&self, id: &str) -> Result<Option<Meeting>> {
        let sql = format!("SELECT {MEETING_COLUMNS} FROM meetings m WHERE m.id = ?1");
        self.conn
            .query_row(&sql, [id], meeting_from_row)
            .optional()?
            .transpose()
    }

    pub fn list_meetings(&self) -> Result<Vec<Meeting>> {
        let sql = format!(
            "SELECT {MEETING_COLUMNS} FROM meetings m ORDER BY m.started_at_ms DESC, m.id DESC"
        );
        let mut stmt = self.conn.prepare(&sql)?;
        let rows = stmt.query_map([], meeting_from_row)?;
        rows.map(|r| r?).collect()
    }

    pub fn meeting_detail(&self, id: &str) -> Result<Option<MeetingDetail>> {
        let Some(meeting) = self.meeting(id)? else {
            return Ok(None);
        };
        let mut stmt = self.conn.prepare(
            "SELECT id, start_ms, end_ms, text, source, speaker_id FROM transcript_segments \
             WHERE meeting_id = ?1 ORDER BY start_ms, source, id",
        )?;
        let segments = stmt
            .query_map([id], |r| {
                let source: String = r.get(4)?;
                let speaker_id: Option<String> = r.get(5)?;
                Ok(AudioSource::parse(&source).map(|source| TranscriptSegment {
                    id: r.get(0).unwrap_or_default(),
                    start_ms: r.get::<_, i64>(1).unwrap_or(0) as u64,
                    end_ms: r.get::<_, i64>(2).unwrap_or(0) as u64,
                    text: r.get(3).unwrap_or_default(),
                    source,
                    is_final: true,
                    speaker_id,
                }))
            })?
            .map(|r| r?.ok_or(StorageError::Corrupt))
            .collect::<Result<Vec<_>>>()?;
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, source, start_ms, duration_ms, reason FROM capture_gaps \
             WHERE meeting_id = ?1 ORDER BY start_ms, source, id",
        )?;
        let gaps = stmt
            .query_map([id], |r| {
                let kind: String = r.get(1)?;
                let source: String = r.get(2)?;
                Ok(CaptureGapKind::parse(&kind)
                    .zip(AudioSource::parse(&source))
                    .map(|(kind, source)| CaptureGap {
                        id: r.get(0).unwrap_or_default(),
                        kind,
                        source,
                        start_ms: r.get::<_, i64>(3).unwrap_or(0) as u64,
                        duration_ms: r.get::<_, i64>(4).unwrap_or(0) as u64,
                        reason: r.get(5).unwrap_or_default(),
                    }))
            })?
            .map(|r| r?.ok_or(StorageError::Corrupt))
            .collect::<Result<Vec<_>>>()?;
        let notes = self.get_meeting_notes(id)?;
        let latest_summary = self.latest_summary_version(id)?;
        Ok(Some(MeetingDetail {
            meeting,
            segments,
            gaps,
            notes,
            latest_summary,
        }))
    }

    /// Aplica um evento da máquina de estados e persiste o resultado (INV-06).
    pub fn apply_event(&mut self, id: &str, event: MeetingEvent) -> Result<Meeting> {
        let m = self.meeting(id)?.ok_or(StorageError::NotFound)?;
        let next = MeetingState {
            status: m.status,
            failed_stage: m.failed_stage,
        }
        .apply(event)?;
        let now = now_ms() as i64;
        let ended = matches!(
            next.status,
            MeetingStatus::Transcribed | MeetingStatus::Failed
        )
        .then_some(now);
        self.conn.execute(
            "UPDATE meetings SET status = ?2, failed_stage = ?3, ended_at_ms = COALESCE(?4, ended_at_ms), \
             updated_at_ms = ?5 WHERE id = ?1",
            params![id, next.status.as_str(), next.failed_stage.map(|s| s.as_str()), ended, now],
        )?;
        self.meeting(id)?.ok_or(StorageError::NotFound)
    }

    pub fn rename_meeting(&mut self, id: &str, title: &str) -> Result<()> {
        let Some(existing) = self.meeting(id)? else {
            return Err(StorageError::NotFound);
        };
        if existing.remote_readonly {
            return Err(StorageError::ReadOnly);
        }
        self.conn.execute(
            "UPDATE meetings SET title = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![id, title.trim(), now_ms() as i64],
        )?;
        Ok(())
    }

    pub fn set_duration(&mut self, id: &str, duration_ms: u64) -> Result<()> {
        let n = self.conn.execute(
            "UPDATE meetings SET duration_ms = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![id, duration_ms as i64, now_ms() as i64],
        )?;
        if n == 0 {
            Err(StorageError::NotFound)
        } else {
            Ok(())
        }
    }

    pub fn set_billable_duration(&mut self, id: &str, billable_duration_ms: u64) -> Result<()> {
        let n = self.conn.execute(
            "UPDATE meetings SET billable_duration_ms = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![id, billable_duration_ms as i64, now_ms() as i64],
        )?;
        if n == 0 {
            Err(StorageError::NotFound)
        } else {
            Ok(())
        }
    }

    /// Grava segmentos finais numa transação; o mesmo `id` não duplica (idempotente).
    pub fn save_segments(
        &mut self,
        meeting_id: &str,
        segments: &[TranscriptSegment],
    ) -> Result<()> {
        if segments.iter().any(|s| s.start_ms > s.end_ms) {
            return Err(StorageError::InvalidSegment);
        }
        let tx = self.conn.transaction()?;
        {
            let mut stmt = tx.prepare(
                "INSERT OR IGNORE INTO transcript_segments (id, meeting_id, source, start_ms, end_ms, text, speaker_id) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            )?;
            for s in segments {
                stmt.execute(params![
                    s.id,
                    meeting_id,
                    s.source.as_str(),
                    s.start_ms as i64,
                    s.end_ms as i64,
                    s.text,
                    s.speaker_id
                ])?;
            }
        }
        tx.commit()?;
        Ok(())
    }

    pub fn save_gap(&mut self, meeting_id: &str, gap: &CaptureGap) -> Result<()> {
        self.conn.execute(
            "INSERT OR IGNORE INTO capture_gaps (id, meeting_id, kind, source, start_ms, duration_ms, reason) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                gap.id,
                meeting_id,
                gap.kind.as_str(),
                gap.source.as_str(),
                gap.start_ms as i64,
                gap.duration_ms as i64,
                gap.reason
            ],
        )?;
        Ok(())
    }

    /// Inicialização: reunião que ficou gravando, pausada, finalizando ou processando IA
    /// (o app caiu) vira `failed` com a etapa e a marca `interrupted`, sem perder segmentos.
    pub fn recover_interrupted(&mut self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id FROM meetings WHERE remote_readonly = 0 AND status IN ('recording','paused','finalizing','processing') ORDER BY started_at_ms")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        drop(stmt);
        for id in &ids {
            let m = self.meeting(id)?.ok_or(StorageError::NotFound)?;
            let stage = match m.status {
                MeetingStatus::Finalizing => FailureStage::Finalization,
                MeetingStatus::Processing => FailureStage::AiProcessing,
                _ => FailureStage::Capture,
            };
            self.apply_event(id, MeetingEvent::Fail(stage))?;
            self.conn
                .execute("UPDATE meetings SET interrupted = 1 WHERE id = ?1", [id])?;
        }
        Ok(ids)
    }

    /// Exclusão permanente (R3.5, INV-11). Devolve `false` se a reunião não existia.
    pub fn delete_meeting(&mut self, id: &str) -> Result<bool> {
        self.delete_meeting_internal(id, false, true)
    }

    /// Exclusão iniciada pelo usuário: bloqueia reuniões `remote_readonly` e, quando
    /// `enqueue_remote_delete` está ativo para uma reunião sincronizada, remove atomicamente
    /// qualquer `upsert_meeting` pendente e enfileira `delete_meeting` (R4.2, INV-11).
    pub fn delete_user_meeting(&mut self, id: &str, enqueue_remote_delete: bool) -> Result<bool> {
        self.delete_meeting_internal(id, enqueue_remote_delete, false)
    }

    fn delete_meeting_internal(
        &mut self,
        id: &str,
        enqueue_remote_delete: bool,
        allow_readonly: bool,
    ) -> Result<bool> {
        let existing = self.meeting(id)?;
        let Some(m) = existing else {
            return Ok(false);
        };
        if m.remote_readonly && !allow_readonly {
            return Err(StorageError::ReadOnly);
        }
        let should_queue_delete = enqueue_remote_delete
            && !m.remote_readonly
            && (m.synced_at_ms.is_some() || m.workspace_id.is_some());

        let now = now_ms() as i64;
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM summary_action_items WHERE meeting_id = ?1",
            [id],
        )?;
        tx.execute("DELETE FROM summary_decisions WHERE meeting_id = ?1", [id])?;
        tx.execute("DELETE FROM summary_versions WHERE meeting_id = ?1", [id])?;
        tx.execute("DELETE FROM meeting_notes WHERE meeting_id = ?1", [id])?;
        tx.execute(
            "DELETE FROM transcript_segments WHERE meeting_id = ?1",
            [id],
        )?;
        tx.execute("DELETE FROM capture_gaps WHERE meeting_id = ?1", [id])?;
        let n = tx.execute("DELETE FROM meetings WHERE id = ?1", [id])?;
        // Anti-ressurreição (R4.2): excluir remove atomicamente qualquer upsert pendente.
        tx.execute(
            "DELETE FROM sync_queue WHERE meeting_id = ?1 AND operation = 'upsert_meeting'",
            [id],
        )?;
        if should_queue_delete {
            let already_queued: i64 = tx.query_row(
                "SELECT COUNT(*) FROM sync_queue WHERE meeting_id = ?1 AND operation = 'delete_meeting'",
                [id],
                |r| r.get(0),
            )?;
            if already_queued == 0 {
                tx.execute(
                    "INSERT INTO sync_queue (meeting_id, operation, attempts, created_at_ms, updated_at_ms) \
                     VALUES (?1, 'delete_meeting', 0, ?2, ?2)",
                    params![id, now],
                )?;
            }
        }
        tx.commit()?;
        // Leva o conteúdo apagado do WAL para o arquivo principal (já zerado pelo
        // secure_delete) e esvazia o WAL.
        self.conn
            .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        Ok(n > 0)
    }

    /// (reuniões, segmentos, lacunas) com o id dado (testes de exclusão).
    pub fn count_rows_for_meeting(&self, id: &str) -> Result<(u64, u64, u64)> {
        let count = |sql: &str| -> Result<u64> {
            Ok(self.conn.query_row(sql, [id], |r| r.get::<_, i64>(0))? as u64)
        };
        Ok((
            count("SELECT COUNT(*) FROM meetings WHERE id = ?1")?,
            count("SELECT COUNT(*) FROM transcript_segments WHERE meeting_id = ?1")?,
            count("SELECT COUNT(*) FROM capture_gaps WHERE meeting_id = ?1")?,
        ))
    }

    pub fn get_setting(&self, key: &str) -> Result<Option<String>> {
        Ok(self
            .conn
            .query_row(
                "SELECT value FROM app_settings WHERE key = ?1",
                [key],
                |r| r.get(0),
            )
            .optional()?)
    }

    pub fn set_setting(&mut self, key: &str, value: &str) -> Result<()> {
        self.conn.execute(
            "INSERT INTO app_settings (key, value) VALUES (?1, ?2) ON CONFLICT (key) DO UPDATE SET value = excluded.value",
            params![key, value],
        )?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Notas manuais, templates e resumos (Spec 004)

    pub fn get_meeting_notes(&self, meeting_id: &str) -> Result<String> {
        Ok(self
            .conn
            .query_row(
                "SELECT content FROM meeting_notes WHERE meeting_id = ?1",
                [meeting_id],
                |r| r.get::<_, String>(0),
            )
            .optional()?
            .unwrap_or_default())
    }

    pub fn save_meeting_notes(&mut self, meeting_id: &str, content: &str) -> Result<()> {
        let Some(m) = self.meeting(meeting_id)? else {
            return Err(StorageError::NotFound);
        };
        if m.remote_readonly {
            return Err(StorageError::ReadOnly);
        }
        self.conn.execute(
            "INSERT INTO meeting_notes (meeting_id, content, updated_at_ms) VALUES (?1, ?2, ?3) \
             ON CONFLICT (meeting_id) DO UPDATE SET content = excluded.content, updated_at_ms = excluded.updated_at_ms",
            params![meeting_id, content, now_ms() as i64],
        )?;
        Ok(())
    }

    pub fn list_summary_templates(&self) -> Result<Vec<SummaryTemplate>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, kind, name, instructions FROM summary_templates ORDER BY CASE kind \
             WHEN 'technical' THEN 0 WHEN 'commercial' THEN 1 WHEN 'management' THEN 2 ELSE 3 END, name",
        )?;
        let rows = stmt.query_map([], |r| {
            let kind: String = r.get(1)?;
            Ok(
                SummaryTemplateKind::parse(&kind).map(|kind| SummaryTemplate {
                    id: r.get(0).unwrap_or_default(),
                    kind,
                    name: r.get(2).unwrap_or_default(),
                    instructions: r.get(3).unwrap_or_default(),
                }),
            )
        })?;
        rows.map(|r| r?.ok_or(StorageError::Corrupt)).collect()
    }

    pub fn get_summary_template(&self, id: &str) -> Result<Option<SummaryTemplate>> {
        self.conn
            .query_row(
                "SELECT id, kind, name, instructions FROM summary_templates WHERE id = ?1",
                [id],
                |r| {
                    let kind: String = r.get(1)?;
                    Ok(
                        SummaryTemplateKind::parse(&kind).map(|kind| SummaryTemplate {
                            id: r.get(0).unwrap_or_default(),
                            kind,
                            name: r.get(2).unwrap_or_default(),
                            instructions: r.get(3).unwrap_or_default(),
                        }),
                    )
                },
            )
            .optional()?
            .map(|opt| opt.ok_or(StorageError::Corrupt))
            .transpose()
    }

    pub fn save_custom_template(
        &mut self,
        id: Option<&str>,
        name: &str,
        instructions: &str,
    ) -> Result<SummaryTemplate> {
        let tpl_id = id
            .filter(|s| !s.trim().is_empty())
            .map(str::to_owned)
            .unwrap_or_else(|| format!("tpl-custom-{}", uuid::Uuid::now_v7()));
        let clean_name = if name.trim().is_empty() {
            "Personalizada"
        } else {
            name.trim()
        };
        self.conn.execute(
            "INSERT INTO summary_templates (id, kind, name, instructions, updated_at_ms) VALUES (?1, 'custom', ?2, ?3, ?4) \
             ON CONFLICT (id) DO UPDATE SET name = excluded.name, instructions = excluded.instructions, updated_at_ms = excluded.updated_at_ms \
             WHERE summary_templates.kind = 'custom'",
            params![tpl_id, clean_name, instructions.trim(), now_ms() as i64],
        )?;
        self.get_summary_template(&tpl_id)?
            .ok_or(StorageError::NotFound)
    }

    pub fn save_summary_version(
        &mut self,
        meeting_id: &str,
        template_id: &str,
        output: &MeetingSummaryOutput,
    ) -> Result<SummaryVersion> {
        if self.meeting(meeting_id)?.is_none() {
            return Err(StorageError::NotFound);
        }
        let version_id = uuid::Uuid::now_v7().to_string();
        let created_at_ms = now_ms();
        let open_questions_json =
            serde_json::to_string(&output.open_questions).map_err(|_| StorageError::Corrupt)?;
        let topics_json =
            serde_json::to_string(&output.topics).map_err(|_| StorageError::Corrupt)?;

        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO summary_versions (id, meeting_id, template_id, summary, open_questions_json, topics_json, created_at_ms) \
             VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
            params![
                version_id,
                meeting_id,
                template_id,
                output.summary,
                open_questions_json,
                topics_json,
                created_at_ms as i64
            ],
        )?;

        let mut decisions = Vec::with_capacity(output.decisions.len());
        for d in &output.decisions {
            let dec_id = uuid::Uuid::now_v7().to_string();
            let segs_json =
                serde_json::to_string(&d.segment_ids).map_err(|_| StorageError::Corrupt)?;
            tx.execute(
                "INSERT INTO summary_decisions (id, version_id, meeting_id, text, segment_ids_json, status) \
                 VALUES (?1, ?2, ?3, ?4, ?5, 'pending_review')",
                params![dec_id, version_id, meeting_id, d.text, segs_json],
            )?;
            decisions.push(SummaryDecision {
                id: dec_id,
                text: d.text.clone(),
                segment_ids: d.segment_ids.clone(),
                status: ActionItemStatus::PendingReview,
            });
        }

        let mut action_items = Vec::with_capacity(output.action_items.len());
        for item in &output.action_items {
            let item_id = uuid::Uuid::now_v7().to_string();
            let segs_json =
                serde_json::to_string(&item.segment_ids).map_err(|_| StorageError::Corrupt)?;
            tx.execute(
                "INSERT INTO summary_action_items (id, version_id, meeting_id, title, assignee, due_date, segment_ids_json, status) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, 'pending_review')",
                params![
                    item_id,
                    version_id,
                    meeting_id,
                    item.title,
                    item.assignee,
                    item.due_date,
                    segs_json
                ],
            )?;
            action_items.push(SummaryActionItem {
                id: item_id,
                title: item.title.clone(),
                assignee: item.assignee.clone(),
                due_date: item.due_date.clone(),
                segment_ids: item.segment_ids.clone(),
                status: ActionItemStatus::PendingReview,
            });
        }

        tx.commit()?;
        Ok(SummaryVersion {
            id: version_id,
            meeting_id: meeting_id.to_owned(),
            template_id: template_id.to_owned(),
            summary: output.summary.clone(),
            decisions,
            action_items,
            open_questions: output.open_questions.clone(),
            topics: output.topics.clone(),
            created_at: iso8601_utc(created_at_ms),
        })
    }

    pub fn latest_summary_version(&self, meeting_id: &str) -> Result<Option<SummaryVersion>> {
        let row = self
            .conn
            .query_row(
                "SELECT id, template_id, summary, open_questions_json, topics_json, created_at_ms \
                 FROM summary_versions WHERE meeting_id = ?1 ORDER BY created_at_ms DESC, id DESC LIMIT 1",
                [meeting_id],
                |r| {
                    Ok((
                        r.get::<_, String>(0)?,
                        r.get::<_, String>(1)?,
                        r.get::<_, String>(2)?,
                        r.get::<_, String>(3)?,
                        r.get::<_, String>(4)?,
                        r.get::<_, i64>(5)? as u64,
                    ))
                },
            )
            .optional()?;
        let Some((id, template_id, summary, oq_json, topics_json, created_at_ms)) = row else {
            return Ok(None);
        };
        let open_questions: Vec<String> =
            serde_json::from_str(&oq_json).map_err(|_| StorageError::Corrupt)?;
        let topics: Vec<String> =
            serde_json::from_str(&topics_json).map_err(|_| StorageError::Corrupt)?;

        let mut d_stmt = self.conn.prepare(
            "SELECT id, text, segment_ids_json, status FROM summary_decisions WHERE version_id = ?1 ORDER BY rowid",
        )?;
        let decisions = d_stmt
            .query_map([&id], |r| {
                let segs_json: String = r.get(2)?;
                let status_str: String = r.get(3)?;
                let segs = serde_json::from_str::<Vec<String>>(&segs_json).ok();
                let status = ActionItemStatus::parse(&status_str);
                Ok(segs
                    .zip(status)
                    .map(|(segment_ids, status)| SummaryDecision {
                        id: r.get(0).unwrap_or_default(),
                        text: r.get(1).unwrap_or_default(),
                        segment_ids,
                        status,
                    }))
            })?
            .map(|r| r?.ok_or(StorageError::Corrupt))
            .collect::<Result<Vec<_>>>()?;

        let mut a_stmt = self.conn.prepare(
            "SELECT id, title, assignee, due_date, segment_ids_json, status FROM summary_action_items WHERE version_id = ?1 ORDER BY rowid",
        )?;
        let action_items = a_stmt
            .query_map([&id], |r| {
                let segs_json: String = r.get(4)?;
                let status_str: String = r.get(5)?;
                let segs = serde_json::from_str::<Vec<String>>(&segs_json).ok();
                let status = ActionItemStatus::parse(&status_str);
                Ok(segs
                    .zip(status)
                    .map(|(segment_ids, status)| SummaryActionItem {
                        id: r.get(0).unwrap_or_default(),
                        title: r.get(1).unwrap_or_default(),
                        assignee: r.get(2).unwrap_or(None),
                        due_date: r.get(3).unwrap_or(None),
                        segment_ids,
                        status,
                    }))
            })?
            .map(|r| r?.ok_or(StorageError::Corrupt))
            .collect::<Result<Vec<_>>>()?;

        Ok(Some(SummaryVersion {
            id,
            meeting_id: meeting_id.to_owned(),
            template_id,
            summary,
            decisions,
            action_items,
            open_questions,
            topics,
            created_at: iso8601_utc(created_at_ms),
        }))
    }

    pub fn update_action_item(
        &mut self,
        id: &str,
        title: &str,
        assignee: Option<&str>,
        due_date: Option<&str>,
        status: ActionItemStatus,
    ) -> Result<()> {
        if let Some(d) = due_date
            && !is_valid_iso_date(d)
        {
            return Err(StorageError::InvalidSegment);
        }
        let owner_meeting: Option<String> = self
            .conn
            .query_row(
                "SELECT meeting_id FROM summary_action_items WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(meeting_id) = owner_meeting else {
            return Err(StorageError::NotFound);
        };
        if self
            .meeting(&meeting_id)?
            .is_some_and(|m| m.remote_readonly)
        {
            return Err(StorageError::ReadOnly);
        }
        let clean_assignee = assignee.map(str::trim).filter(|s| !s.is_empty());
        self.conn.execute(
            "UPDATE summary_action_items SET title = ?2, assignee = ?3, due_date = ?4, status = ?5 WHERE id = ?1",
            params![id, title.trim(), clean_assignee, due_date, status.as_str()],
        )?;
        Ok(())
    }

    pub fn update_decision_status(&mut self, id: &str, status: ActionItemStatus) -> Result<()> {
        let owner_meeting: Option<String> = self
            .conn
            .query_row(
                "SELECT meeting_id FROM summary_decisions WHERE id = ?1",
                [id],
                |r| r.get(0),
            )
            .optional()?;
        let Some(meeting_id) = owner_meeting else {
            return Err(StorageError::NotFound);
        };
        if self
            .meeting(&meeting_id)?
            .is_some_and(|m| m.remote_readonly)
        {
            return Err(StorageError::ReadOnly);
        }
        self.conn.execute(
            "UPDATE summary_decisions SET status = ?2 WHERE id = ?1",
            params![id, status.as_str()],
        )?;
        Ok(())
    }

    pub fn delete_setting(&mut self, key: &str) -> Result<()> {
        self.conn
            .execute("DELETE FROM app_settings WHERE key = ?1", [key])?;
        Ok(())
    }

    // -----------------------------------------------------------------------
    // Fila de sincronização FIFO e snapshots remotos (Spec 005 — R4.2)

    pub fn enqueue_sync_upsert(&mut self, meeting_id: &str) -> Result<()> {
        let Some(m) = self.meeting(meeting_id)? else {
            return Ok(());
        };
        if m.remote_readonly {
            return Ok(());
        }
        let now = now_ms() as i64;
        let tx = self.conn.transaction()?;
        let has_delete: i64 = tx.query_row(
            "SELECT COUNT(*) FROM sync_queue WHERE meeting_id = ?1 AND operation = 'delete_meeting'",
            [meeting_id],
            |r| r.get(0),
        )?;
        if has_delete > 0 {
            tx.commit()?;
            return Ok(());
        }
        let has_upsert: i64 = tx.query_row(
            "SELECT COUNT(*) FROM sync_queue WHERE meeting_id = ?1 AND operation = 'upsert_meeting'",
            [meeting_id],
            |r| r.get(0),
        )?;
        if has_upsert == 0 {
            tx.execute(
                "INSERT INTO sync_queue (meeting_id, operation, attempts, created_at_ms, updated_at_ms) \
                 VALUES (?1, 'upsert_meeting', 0, ?2, ?2)",
                params![meeting_id, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    /// Enfileira `delete_meeting` e remove atomicamente qualquer `upsert_meeting` pendente
    /// para o mesmo `meeting_id` na mesma transação SQLite (R4.2, INV-11).
    pub fn enqueue_sync_delete(&mut self, meeting_id: &str) -> Result<()> {
        let now = now_ms() as i64;
        let tx = self.conn.transaction()?;
        tx.execute(
            "DELETE FROM sync_queue WHERE meeting_id = ?1 AND operation = 'upsert_meeting'",
            [meeting_id],
        )?;
        let has_delete: i64 = tx.query_row(
            "SELECT COUNT(*) FROM sync_queue WHERE meeting_id = ?1 AND operation = 'delete_meeting'",
            [meeting_id],
            |r| r.get(0),
        )?;
        if has_delete == 0 {
            tx.execute(
                "INSERT INTO sync_queue (meeting_id, operation, attempts, created_at_ms, updated_at_ms) \
                 VALUES (?1, 'delete_meeting', 0, ?2, ?2)",
                params![meeting_id, now],
            )?;
        }
        tx.commit()?;
        Ok(())
    }

    pub fn list_sync_queue(&self) -> Result<Vec<SyncQueueItem>> {
        let mut stmt = self.conn.prepare(
            "SELECT id, meeting_id, operation, attempts, last_error, created_at_ms, updated_at_ms \
             FROM sync_queue ORDER BY id ASC",
        )?;
        let rows = stmt.query_map([], |r| {
            let op_str: String = r.get(2)?;
            Ok(SyncOperation::parse(&op_str).map(|operation| SyncQueueItem {
                id: r.get(0).unwrap_or(0),
                meeting_id: r.get(1).unwrap_or_default(),
                operation,
                attempts: r.get::<_, i64>(3).unwrap_or(0) as u64,
                last_error: r.get(4).unwrap_or(None),
                created_at_ms: r.get::<_, i64>(5).unwrap_or(0) as u64,
                updated_at_ms: r.get::<_, i64>(6).unwrap_or(0) as u64,
            }))
        })?;
        rows.map(|r| r?.ok_or(StorageError::Corrupt)).collect()
    }

    pub fn count_sync_queue(&self) -> Result<u64> {
        Ok(self
            .conn
            .query_row("SELECT COUNT(*) FROM sync_queue", [], |r| r.get::<_, i64>(0))?
            as u64)
    }

    pub fn complete_sync_queue_item(&mut self, queue_id: i64) -> Result<()> {
        self.conn
            .execute("DELETE FROM sync_queue WHERE id = ?1", [queue_id])?;
        Ok(())
    }

    pub fn record_sync_queue_failure(&mut self, queue_id: i64, error: &str) -> Result<()> {
        self.conn.execute(
            "UPDATE sync_queue SET attempts = attempts + 1, last_error = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![queue_id, error, now_ms() as i64],
        )?;
        Ok(())
    }

    pub fn mark_meeting_synced(
        &mut self,
        id: &str,
        workspace_id: &str,
        owner_id: &str,
        visibility: MeetingVisibility,
        sync_revision: u64,
    ) -> Result<()> {
        let now = now_ms() as i64;
        self.conn.execute(
            "UPDATE meetings SET workspace_id = ?2, owner_id = ?3, visibility = ?4, \
             sync_revision = ?5, synced_at_ms = ?6, sync_conflict = NULL WHERE id = ?1",
            params![
                id,
                workspace_id,
                owner_id,
                visibility.as_str(),
                sync_revision as i64,
                now
            ],
        )?;
        Ok(())
    }

    pub fn set_meeting_sync_conflict(&mut self, id: &str, conflict: Option<&str>) -> Result<()> {
        self.conn.execute(
            "UPDATE meetings SET sync_conflict = ?2 WHERE id = ?1",
            params![id, conflict],
        )?;
        Ok(())
    }

    pub fn get_note_sync_revision(&self, meeting_id: &str) -> Result<u64> {
        Ok(self
            .conn
            .query_row(
                "SELECT sync_revision FROM meeting_notes WHERE meeting_id = ?1",
                [meeting_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0) as u64)
    }

    pub fn mark_note_synced(&mut self, meeting_id: &str, revision: u64) -> Result<()> {
        self.conn.execute(
            "UPDATE meeting_notes SET sync_revision = ?2 WHERE meeting_id = ?1",
            params![meeting_id, revision as i64],
        )?;
        Ok(())
    }

    pub fn get_summary_sync_revision(&self, version_id: &str) -> Result<u64> {
        Ok(self
            .conn
            .query_row(
                "SELECT sync_revision FROM summary_versions WHERE id = ?1",
                [version_id],
                |r| r.get::<_, i64>(0),
            )
            .optional()?
            .unwrap_or(0) as u64)
    }

    pub fn mark_summary_synced(&mut self, version_id: &str, revision: u64) -> Result<()> {
        self.conn.execute(
            "UPDATE summary_versions SET sync_revision = ?2 WHERE id = ?1",
            params![version_id, revision as i64],
        )?;
        Ok(())
    }

    pub fn list_unsynced_local_meeting_ids(&self) -> Result<Vec<String>> {
        let mut stmt = self.conn.prepare(
            "SELECT id FROM meetings \
             WHERE remote_readonly = 0 AND synced_at_ms IS NULL \
               AND status IN ('transcribed','ready','failed') \
             ORDER BY started_at_ms ASC, id ASC",
        )?;
        let rows = stmt.query_map([], |r| r.get::<_, String>(0))?;
        rows.collect::<rusqlite::Result<Vec<_>>>()
            .map_err(Into::into)
    }

    /// Grava ou atualiza uma cópia local somente leitura de reunião compartilhada por outro membro.
    pub fn upsert_remote_readonly_meeting(&mut self, snap: &RemoteMeetingSnapshot) -> Result<()> {
        let now = now_ms() as i64;
        let tx = self.conn.transaction()?;
        tx.execute(
            "INSERT INTO meetings ( \
                id, title, status, failed_stage, mode, stt_provider, billable_duration_ms, \
                started_at_ms, ended_at_ms, duration_ms, interrupted, updated_at_ms, \
                workspace_id, visibility, owner_id, sync_revision, synced_at_ms, remote_readonly, sync_conflict \
             ) VALUES (?1, ?2, ?3, ?4, 'live', ?5, ?6, ?7, ?8, ?9, ?10, ?11, ?12, ?13, ?14, ?15, ?11, 1, NULL) \
             ON CONFLICT (id) DO UPDATE SET \
                title = excluded.title, \
                status = excluded.status, \
                failed_stage = excluded.failed_stage, \
                stt_provider = excluded.stt_provider, \
                billable_duration_ms = excluded.billable_duration_ms, \
                started_at_ms = excluded.started_at_ms, \
                ended_at_ms = excluded.ended_at_ms, \
                duration_ms = excluded.duration_ms, \
                interrupted = excluded.interrupted, \
                updated_at_ms = excluded.updated_at_ms, \
                workspace_id = excluded.workspace_id, \
                visibility = excluded.visibility, \
                owner_id = excluded.owner_id, \
                sync_revision = excluded.sync_revision, \
                synced_at_ms = excluded.synced_at_ms, \
                remote_readonly = 1, \
                sync_conflict = NULL",
            params![
                snap.id,
                snap.title.trim(),
                snap.status.as_str(),
                snap.failed_stage.map(|s| s.as_str()),
                snap.stt_provider.as_str(),
                snap.billable_duration_ms as i64,
                snap.started_at_ms as i64,
                snap.ended_at_ms.map(|v| v as i64),
                snap.duration_ms as i64,
                i64::from(snap.interrupted),
                now,
                snap.workspace_id,
                snap.visibility.as_str(),
                snap.owner_id,
                snap.sync_revision as i64,
            ],
        )?;

        tx.execute(
            "DELETE FROM transcript_segments WHERE meeting_id = ?1",
            [&snap.id],
        )?;
        for s in &snap.segments {
            if s.start_ms > s.end_ms {
                return Err(StorageError::InvalidSegment);
            }
            tx.execute(
                "INSERT OR IGNORE INTO transcript_segments (id, meeting_id, source, start_ms, end_ms, text, speaker_id) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    s.id,
                    snap.id,
                    s.source.as_str(),
                    s.start_ms as i64,
                    s.end_ms as i64,
                    s.text,
                    s.speaker_id,
                ],
            )?;
        }

        tx.execute("DELETE FROM capture_gaps WHERE meeting_id = ?1", [&snap.id])?;
        for g in &snap.gaps {
            tx.execute(
                "INSERT OR IGNORE INTO capture_gaps (id, meeting_id, kind, source, start_ms, duration_ms, reason) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7)",
                params![
                    g.id,
                    snap.id,
                    g.kind.as_str(),
                    g.source.as_str(),
                    g.start_ms as i64,
                    g.duration_ms as i64,
                    g.reason,
                ],
            )?;
        }

        tx.execute(
            "DELETE FROM meeting_notes WHERE meeting_id = ?1",
            [&snap.id],
        )?;
        if let Some((content, rev)) = &snap.note {
            tx.execute(
                "INSERT INTO meeting_notes (meeting_id, content, updated_at_ms, sync_revision) VALUES (?1, ?2, ?3, ?4)",
                params![snap.id, content, now, *rev as i64],
            )?;
        }

        tx.execute(
            "DELETE FROM summary_action_items WHERE meeting_id = ?1",
            [&snap.id],
        )?;
        tx.execute(
            "DELETE FROM summary_decisions WHERE meeting_id = ?1",
            [&snap.id],
        )?;
        tx.execute(
            "DELETE FROM summary_versions WHERE meeting_id = ?1",
            [&snap.id],
        )?;
        if let Some((summary, rev)) = &snap.latest_summary {
            let oq_json = serde_json::to_string(&summary.open_questions)
                .map_err(|_| StorageError::Corrupt)?;
            let topics_json =
                serde_json::to_string(&summary.topics).map_err(|_| StorageError::Corrupt)?;
            let created_ms = parse_iso8601_utc_ms(&summary.created_at).unwrap_or(now as u64);
            tx.execute(
                "INSERT INTO summary_versions (id, meeting_id, template_id, summary, open_questions_json, topics_json, created_at_ms, sync_revision) \
                 VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                params![
                    summary.id,
                    snap.id,
                    summary.template_id,
                    summary.summary,
                    oq_json,
                    topics_json,
                    created_ms as i64,
                    *rev as i64,
                ],
            )?;
            for d in &summary.decisions {
                let segs_json =
                    serde_json::to_string(&d.segment_ids).map_err(|_| StorageError::Corrupt)?;
                tx.execute(
                    "INSERT INTO summary_decisions (id, version_id, meeting_id, text, segment_ids_json, status) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6)",
                    params![d.id, summary.id, snap.id, d.text, segs_json, d.status.as_str()],
                )?;
            }
            for a in &summary.action_items {
                let segs_json =
                    serde_json::to_string(&a.segment_ids).map_err(|_| StorageError::Corrupt)?;
                tx.execute(
                    "INSERT INTO summary_action_items (id, version_id, meeting_id, title, assignee, due_date, segment_ids_json, status) \
                     VALUES (?1, ?2, ?3, ?4, ?5, ?6, ?7, ?8)",
                    params![
                        a.id,
                        summary.id,
                        snap.id,
                        a.title,
                        a.assignee,
                        a.due_date,
                        segs_json,
                        a.status.as_str(),
                    ],
                )?;
            }
        }

        tx.commit()?;
        Ok(())
    }

    fn purge_revoked_remote_readonly_in_tx(
        tx: &rusqlite::Transaction<'_>,
        active_workspace_id: Option<&str>,
        active_remote_ids: &HashSet<String>,
    ) -> Result<Vec<String>> {
        let mut stmt =
            tx.prepare("SELECT id, workspace_id FROM meetings WHERE remote_readonly = 1")?;
        let candidates: Vec<(String, Option<String>)> = stmt
            .query_map([], |r| Ok((r.get::<_, String>(0)?, r.get::<_, Option<String>>(1)?)))?
            .collect::<rusqlite::Result<_>>()?;
        drop(stmt);

        let mut purged = Vec::new();
        for (id, ws_id) in candidates {
            let belongs_to_active_ws =
                active_workspace_id.is_some() && ws_id.as_deref() == active_workspace_id;
            if !belongs_to_active_ws || !active_remote_ids.contains(&id) {
                tx.execute(
                    "DELETE FROM summary_action_items WHERE meeting_id = ?1",
                    [&id],
                )?;
                tx.execute("DELETE FROM summary_decisions WHERE meeting_id = ?1", [&id])?;
                tx.execute("DELETE FROM summary_versions WHERE meeting_id = ?1", [&id])?;
                tx.execute("DELETE FROM meeting_notes WHERE meeting_id = ?1", [&id])?;
                tx.execute(
                    "DELETE FROM transcript_segments WHERE meeting_id = ?1",
                    [&id],
                )?;
                tx.execute("DELETE FROM capture_gaps WHERE meeting_id = ?1", [&id])?;
                tx.execute("DELETE FROM sync_queue WHERE meeting_id = ?1", [&id])?;
                tx.execute("DELETE FROM meetings WHERE id = ?1", [&id])?;
                purged.push(id);
            }
        }
        Ok(purged)
    }

    /// Purga imediatamente todas as reuniões `remote_readonly` que pertencem a outro workspace
    /// ou deixaram de aparecer na listagem autorizada do servidor (revogação offline -> online, R4.2).
    pub fn purge_revoked_remote_readonly(
        &mut self,
        active_workspace_id: Option<&str>,
        active_remote_ids: &HashSet<String>,
    ) -> Result<Vec<String>> {
        let tx = self.conn.transaction()?;
        let purged =
            Self::purge_revoked_remote_readonly_in_tx(&tx, active_workspace_id, active_remote_ids)?;
        tx.commit()?;
        if !purged.is_empty() {
            self.conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        }
        Ok(purged)
    }

    /// Aplica alterações de preferências de conta/workspace e purga reuniões `remote_readonly`
    /// fora do workspace alvo dentro de uma única transação SQLite (sem estado parcial em caso de erro).
    pub fn apply_workspace_change_and_purge(
        &mut self,
        settings_to_set: &[(&str, &str)],
        settings_to_delete: &[&str],
        active_workspace_id: Option<&str>,
    ) -> Result<Vec<String>> {
        let tx = self.conn.transaction()?;
        let purged = Self::purge_revoked_remote_readonly_in_tx(
            &tx,
            active_workspace_id,
            &HashSet::new(),
        )?;
        for key in settings_to_delete {
            tx.execute("DELETE FROM app_settings WHERE key = ?1", [*key])?;
        }
        for (key, value) in settings_to_set {
            tx.execute(
                "INSERT INTO app_settings (key, value) VALUES (?1, ?2) \
                 ON CONFLICT(key) DO UPDATE SET value = excluded.value",
                params![*key, *value],
            )?;
        }
        tx.commit()?;
        if !purged.is_empty() {
            self.conn
                .query_row("PRAGMA wal_checkpoint(TRUNCATE)", [], |_| Ok(()))?;
        }
        Ok(purged)
    }
}
