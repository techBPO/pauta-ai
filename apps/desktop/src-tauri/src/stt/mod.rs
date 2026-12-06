//! Transcrição local (Whisper.cpp): contrato do motor, segmentos, deduplicação,
//! VAD, transcritor incremental, catálogo e verificação do modelo.

pub mod dedup;
pub mod live;
pub mod model;
pub mod vad;
pub mod whisper;

use serde::{Deserialize, Serialize};

use crate::capture::AudioSource;

/// Segmento devolvido pelo motor, em ms relativos ao áudio entregue a ele (ou
/// absolutos, depois de deslocados pelo transcritor).
#[derive(Clone, Debug, PartialEq, Eq)]
pub struct Segment {
    pub start_ms: i64,
    pub end_ms: i64,
    pub text: String,
}

/// `TranscriptSegment` de `@pauta/shared`: segmento final de uma fonte.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct TranscriptSegment {
    pub id: String,
    pub start_ms: u64,
    pub end_ms: u64,
    pub text: String,
    pub source: AudioSource,
    #[serde(rename = "final")]
    pub is_final: bool,
}

/// Erros do motor. As mensagens nunca carregam saída do processo (que pode conter
/// texto transcrito).
#[derive(Debug, thiserror::Error)]
pub enum SttError {
    #[error("o motor de transcrição falhou")]
    EngineFailed { exit_code: Option<i32> },
    #[error("o executável do motor de transcrição não foi encontrado")]
    EngineNotFound,
    #[error("a saída do motor de transcrição é inválida")]
    InvalidOutput,
    #[error("o motor de transcrição passou do tempo limite")]
    Timeout,
    #[error("erro de arquivo na transcrição ({0:?})")]
    Io(std::io::ErrorKind),
}

impl SttError {
    /// Código estável para log e UI.
    pub fn code(&self) -> &'static str {
        match self {
            SttError::EngineFailed { .. } => "engine_failed",
            SttError::EngineNotFound => "engine_not_found",
            SttError::InvalidOutput => "invalid_output",
            SttError::Timeout => "engine_timeout",
            SttError::Io(_) => "io_error",
        }
    }
}

impl From<std::io::Error> for SttError {
    fn from(e: std::io::Error) -> Self {
        SttError::Io(e.kind())
    }
}

/// Motor de STT local: recebe áudio 16 kHz mono e devolve segmentos (palavras) com
/// tempos relativos ao início do áudio. Implementado por `whisper::WhisperCli`.
pub trait SttEngine: Send {
    fn transcribe(&mut self, audio_16k: &[f32]) -> Result<Vec<Segment>, SttError>;
}
