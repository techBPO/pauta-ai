//! Captura de áudio: tipos do contrato (`AudioSource`, `CaptureGap`), normalização
//! para 16 kHz mono, nível de sinal, linha do tempo com detecção de lacunas e
//! buffers temporários em disco. A captura WASAPI fica em `windows_wasapi`.

pub mod level;
pub mod resample;
pub mod temp;
pub mod timeline;

#[cfg(windows)]
pub mod windows_wasapi;

use serde::{Deserialize, Serialize};

/// Taxa do áudio normalizado (entrada do Whisper).
pub const SAMPLE_RATE_16K: u32 = 16_000;

/// De onde veio o áudio (`AudioSource` em `@pauta/shared`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, PartialOrd, Ord, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum AudioSource {
    Microphone,
    System,
}

impl AudioSource {
    pub const ALL: [AudioSource; 2] = [AudioSource::Microphone, AudioSource::System];

    pub fn as_str(self) -> &'static str {
        match self {
            AudioSource::Microphone => "microphone",
            AudioSource::System => "system",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|v| v.as_str() == s)
    }
}

/// Tipo de lacuna (`CaptureGapKind` em `@pauta/shared`).
#[derive(Clone, Copy, Debug, PartialEq, Eq, Hash, Serialize, Deserialize)]
#[serde(rename_all = "snake_case")]
pub enum CaptureGapKind {
    Discontinuity,
    TimestampError,
    DeviceChange,
    StreamDrop,
    NetworkDrop,
}

impl CaptureGapKind {
    pub const ALL: [CaptureGapKind; 5] = [
        CaptureGapKind::Discontinuity,
        CaptureGapKind::TimestampError,
        CaptureGapKind::DeviceChange,
        CaptureGapKind::StreamDrop,
        CaptureGapKind::NetworkDrop,
    ];

    pub fn as_str(self) -> &'static str {
        match self {
            CaptureGapKind::Discontinuity => "discontinuity",
            CaptureGapKind::TimestampError => "timestamp_error",
            CaptureGapKind::DeviceChange => "device_change",
            CaptureGapKind::StreamDrop => "stream_drop",
            CaptureGapKind::NetworkDrop => "network_drop",
        }
    }

    pub fn parse(s: &str) -> Option<Self> {
        Self::ALL.into_iter().find(|v| v.as_str() == s)
    }
}

/// Lacuna registrada na reunião (INV-03). `start_ms` é o tempo da reunião (sem as
/// pausas) em que o áudio faltou; `reason` é um código estável, nunca texto livre.
#[derive(Clone, Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CaptureGap {
    pub id: String,
    pub kind: CaptureGapKind,
    pub source: AudioSource,
    pub start_ms: u64,
    pub duration_ms: u64,
    pub reason: String,
}
