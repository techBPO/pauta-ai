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

use std::path::Path;
use std::time::{SystemTime, UNIX_EPOCH};

use rusqlite::{Connection, OptionalExtension, Row, params};
use serde::Serialize;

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
            StorageError::InvalidSegment => "invalid_segment",
            StorageError::InvalidTransition(_) => "invalid_transition",
            StorageError::Corrupt => "corrupt",
            StorageError::Sqlite(_) => "sqlite_error",
        }
    }
}

type Result<T> = std::result::Result<T, StorageError>;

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
];

const MEETING_COLUMNS: &str = "m.id, m.title, m.status, m.failed_stage, m.mode, m.stt_provider, m.billable_duration_ms, \
     m.started_at_ms, m.ended_at_ms, m.duration_ms, m.interrupted, \
     (SELECT COUNT(*) FROM capture_gaps g WHERE g.meeting_id = m.id), \
     (SELECT COUNT(*) FROM transcript_segments s WHERE s.meeting_id = m.id)";

fn meeting_from_row(r: &Row<'_>) -> rusqlite::Result<std::result::Result<Meeting, StorageError>> {
    let status: String = r.get(2)?;
    let stage: Option<String> = r.get(3)?;
    let mode: String = r.get(4)?;
    let provider: String = r.get(5)?;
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
        let n = self.conn.execute(
            "UPDATE meetings SET title = ?2, updated_at_ms = ?3 WHERE id = ?1",
            params![id, title.trim(), now_ms() as i64],
        )?;
        if n == 0 {
            Err(StorageError::NotFound)
        } else {
            Ok(())
        }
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
            .prepare("SELECT id FROM meetings WHERE status IN ('recording','paused','finalizing','processing') ORDER BY started_at_ms")?;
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
        if self.meeting(meeting_id)?.is_none() {
            return Err(StorageError::NotFound);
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
        let clean_assignee = assignee.map(str::trim).filter(|s| !s.is_empty());
        let n = self.conn.execute(
            "UPDATE summary_action_items SET title = ?2, assignee = ?3, due_date = ?4, status = ?5 WHERE id = ?1",
            params![id, title.trim(), clean_assignee, due_date, status.as_str()],
        )?;
        if n == 0 {
            Err(StorageError::NotFound)
        } else {
            Ok(())
        }
    }

    pub fn update_decision_status(&mut self, id: &str, status: ActionItemStatus) -> Result<()> {
        let n = self.conn.execute(
            "UPDATE summary_decisions SET status = ?2 WHERE id = ?1",
            params![id, status.as_str()],
        )?;
        if n == 0 {
            Err(StorageError::NotFound)
        } else {
            Ok(())
        }
    }
}
