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
}

#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingDetailDto {
    pub meeting: MeetingDto,
    pub segments: Vec<TranscriptSegment>,
    pub gaps: Vec<CaptureGap>,
}

impl From<&MeetingDetail> for MeetingDetailDto {
    fn from(d: &MeetingDetail) -> Self {
        Self {
            meeting: (&d.meeting).into(),
            segments: d.segments.clone(),
            gaps: d.gaps.clone(),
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
            let tx = self.conn.transaction()?;
            tx.execute_batch(sql)?;
            tx.pragma_update(None, "user_version", version)?;
            tx.commit()?;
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
        Ok(Some(MeetingDetail {
            meeting,
            segments,
            gaps,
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

    /// Inicialização: reunião que ficou gravando, pausada ou finalizando (o app caiu)
    /// vira `failed` com a etapa e a marca `interrupted`, sem perder segmentos.
    pub fn recover_interrupted(&mut self) -> Result<Vec<String>> {
        let mut stmt = self
            .conn
            .prepare("SELECT id FROM meetings WHERE status IN ('recording','paused','finalizing') ORDER BY started_at_ms")?;
        let ids: Vec<String> = stmt
            .query_map([], |r| r.get(0))?
            .collect::<rusqlite::Result<_>>()?;
        drop(stmt);
        for id in &ids {
            let m = self.meeting(id)?.ok_or(StorageError::NotFound)?;
            let stage = match m.status {
                MeetingStatus::Finalizing => FailureStage::Finalization,
                _ => FailureStage::Capture,
            };
            self.apply_event(id, MeetingEvent::Fail(stage))?;
            self.conn
                .execute("UPDATE meetings SET interrupted = 1 WHERE id = ?1", [id])?;
        }
        Ok(ids)
    }

    /// Exclusão permanente (R3.5). Devolve `false` se a reunião não existia.
    pub fn delete_meeting(&mut self, id: &str) -> Result<bool> {
        let tx = self.conn.transaction()?;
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
}
