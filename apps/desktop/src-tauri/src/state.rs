//! Máquina de estados de `Meeting.status` (R3.2, INV-06), alinhada ao contrato de
//! `@pauta/shared` (`packages/shared/src/state-machine.ts`).

use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum MeetingStatus {
    Draft,
    Recording,
    Paused,
    Finalizing,
    Transcribed,
    Processing,
    Ready,
    Failed,
}

impl MeetingStatus {
    pub const ALL: [MeetingStatus; 8] = [
        MeetingStatus::Draft,
        MeetingStatus::Recording,
        MeetingStatus::Paused,
        MeetingStatus::Finalizing,
        MeetingStatus::Transcribed,
        MeetingStatus::Processing,
        MeetingStatus::Ready,
        MeetingStatus::Failed,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            MeetingStatus::Draft => "draft",
            MeetingStatus::Recording => "recording",
            MeetingStatus::Paused => "paused",
            MeetingStatus::Finalizing => "finalizing",
            MeetingStatus::Transcribed => "transcribed",
            MeetingStatus::Processing => "processing",
            MeetingStatus::Ready => "ready",
            MeetingStatus::Failed => "failed",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|v| v.as_str() == s)
    }
}

/// Etapa em que a reunião falhou; `failed` sempre guarda uma.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum FailureStage {
    Capture,
    Transcription,
    Finalization,
    Persistence,
    AiProcessing,
}

impl FailureStage {
    pub const ALL: [FailureStage; 5] = [
        FailureStage::Capture,
        FailureStage::Transcription,
        FailureStage::Finalization,
        FailureStage::Persistence,
        FailureStage::AiProcessing,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            FailureStage::Capture => "capture",
            FailureStage::Transcription => "transcription",
            FailureStage::Finalization => "finalization",
            FailureStage::Persistence => "persistence",
            FailureStage::AiProcessing => "ai_processing",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|v| v.as_str() == s)
    }
}

/// Transcrição ao vivo ou só depois de encerrar (R2.5).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
pub enum TranscriptionMode {
    #[serde(rename = "live")]
    Live,
    #[serde(rename = "post-meeting")]
    PostMeeting,
}

impl TranscriptionMode {
    pub fn as_str(self) -> &'static str {
        match self {
            TranscriptionMode::Live => "live",
            TranscriptionMode::PostMeeting => "post-meeting",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        match s {
            "live" => Some(TranscriptionMode::Live),
            "post-meeting" => Some(TranscriptionMode::PostMeeting),
            _ => None,
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum MeetingEvent {
    Start,
    Pause,
    Resume,
    Finish,
    CompleteTranscription,
    StartAiProcessing,
    CompleteAiProcessing,
    Fail(FailureStage),
    Retry,
}

impl MeetingEvent {
    pub fn name(self) -> &'static str {
        match self {
            MeetingEvent::Start => "START",
            MeetingEvent::Pause => "PAUSE",
            MeetingEvent::Resume => "RESUME",
            MeetingEvent::Finish => "FINISH",
            MeetingEvent::CompleteTranscription => "COMPLETE_TRANSCRIPTION",
            MeetingEvent::StartAiProcessing => "START_AI_PROCESSING",
            MeetingEvent::CompleteAiProcessing => "COMPLETE_AI_PROCESSING",
            MeetingEvent::Fail(_) => "FAIL",
            MeetingEvent::Retry => "RETRY",
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, thiserror::Error)]
#[error("transição inválida: {event} em {from:?}")]
pub struct InvalidTransition {
    pub from: MeetingStatus,
    pub event: &'static str,
}

/// Arestas do grafo (Spec 002 + Spec 004, INV-06).
pub fn can_transition(from: MeetingStatus, to: MeetingStatus) -> bool {
    use MeetingStatus::*;
    matches!(
        (from, to),
        (Draft, Recording | Failed)
            | (Recording, Paused | Finalizing | Failed)
            | (Paused, Recording | Finalizing | Failed)
            | (Finalizing, Transcribed | Failed)
            | (Transcribed, Processing)
            | (Processing, Ready | Failed)
            | (Ready, Processing)
            | (Failed, Recording | Finalizing | Processing)
    )
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct MeetingState {
    pub status: MeetingStatus,
    pub failed_stage: Option<FailureStage>,
}

impl MeetingState {
    pub fn initial() -> Self {
        Self {
            status: MeetingStatus::Draft,
            failed_stage: None,
        }
    }

    /// Aplica um evento; evento inválido é rejeitado e o estado não muda.
    pub fn apply(self, event: MeetingEvent) -> Result<Self, InvalidTransition> {
        use MeetingStatus::*;
        let invalid = InvalidTransition {
            from: self.status,
            event: event.name(),
        };
        let to = match (self.status, event) {
            (Draft, MeetingEvent::Start) => Recording,
            (Recording, MeetingEvent::Pause) => Paused,
            (Paused, MeetingEvent::Resume) => Recording,
            (Recording | Paused, MeetingEvent::Finish) => Finalizing,
            (Finalizing, MeetingEvent::CompleteTranscription) => Transcribed,
            (Transcribed | Ready, MeetingEvent::StartAiProcessing) => Processing,
            (Processing, MeetingEvent::CompleteAiProcessing) => Ready,
            (from, MeetingEvent::Fail(stage)) if can_transition(from, Failed) => {
                return Ok(Self {
                    status: Failed,
                    failed_stage: Some(stage),
                });
            }
            (Failed, MeetingEvent::Retry) => match self.failed_stage.ok_or(invalid)? {
                FailureStage::Capture | FailureStage::Transcription => Recording,
                FailureStage::Finalization | FailureStage::Persistence => Finalizing,
                FailureStage::AiProcessing => Processing,
            },
            _ => return Err(invalid),
        };
        debug_assert!(can_transition(self.status, to));
        Ok(Self {
            status: to,
            failed_stage: None,
        })
    }
}
