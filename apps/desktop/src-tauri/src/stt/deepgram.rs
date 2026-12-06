//! Cliente WebSocket de transcrição em tempo real com Deepgram Nova-3
//! (Spec 003 — R2.2–R2.5, portado e endurecido a partir do Spike S3).
//!
//! - Endpoints oficiais: `wss://api.deepgram.com/v1/listen` (`us`) ou
//!   `wss://api.eu.deepgram.com/v1/listen` (`eu`), com `mip_opt_out=true` por padrão.
//! - Multicanal 2ch `linear16` 16 kHz: canal 0 = microfone, canal 1 = sistema.
//! - Diarização opcional via `diarize_model=latest` (nunca `diarize=true`).
//! - `KeepAlive` a cada 5 s de silêncio e `CloseStream` no encerramento.
//! - Reconexão com backoff exponencial + jitter, buffer limitado em memória
//!   (emite lacuna `network_drop` se estourar — INV-03), reenvio a no máximo 1,2×
//!   e fronteira monotônica por canal sem duplicar nem perder finais (INV-02).
//! - Erros definitivos de handshake (HTTP 400–404) falham imediatamente sem retry.
//! - A chave de API nunca entra em logs nem mensagens de erro (INV-12).

use std::collections::VecDeque;
use std::sync::mpsc::Receiver;
use std::time::{Duration, Instant};

use futures_util::{SinkExt, StreamExt};
use serde::Deserialize;
use tokio::net::TcpStream;
use tokio::time::{sleep, timeout};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::capture::{AudioSource, CaptureGap, CaptureGapKind, SAMPLE_RATE_16K};
use crate::logging::{LogValue, Logger};
use crate::secrets::ApiKey;
use crate::state::FailureStage;
use crate::stt::{DeepgramRegion, TranscriptSegment};

pub const URL_US: &str = "wss://api.deepgram.com/v1/listen";
pub const URL_EU: &str = "wss://api.eu.deepgram.com/v1/listen";

/// Limite máximo de velocidade de reenvio após reconexão (Spec 003 — R2.3).
pub const MAX_RECOVERY_RATE: f64 = 1.2;

/// Tamanho de cada quadro PCM enviado (50 ms a 16 kHz = 800 amostras/canal).
pub const FRAME_SAMPLES: usize = 800;

/// Desalinhamento máximo entre microfone e sistema antes de preencher silêncio (200 ms).
const MAX_CHANNEL_SKEW_SAMPLES: usize = 3_200;

const KEEPALIVE_MSG: &str = r#"{"type":"KeepAlive"}"#;
const CLOSE_STREAM_MSG: &str = r#"{"type":"CloseStream"}"#;

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum DeepgramError {
    #[error("configuração da Deepgram inválida")]
    InvalidConfig,
    #[error("endpoint da Deepgram não permitido")]
    InvalidEndpoint,
    #[error("falha de autenticação ou requisição na Deepgram")]
    PermanentHandshake,
    #[error("não foi possível conectar à Deepgram")]
    ConnectionFailed,
}

impl DeepgramError {
    pub fn code(&self) -> &'static str {
        match self {
            DeepgramError::InvalidConfig => "deepgram_invalid_config",
            DeepgramError::InvalidEndpoint => "deepgram_invalid_endpoint",
            DeepgramError::PermanentHandshake => "deepgram_permanent_error",
            DeepgramError::ConnectionFailed => "deepgram_connection_failed",
        }
    }
}

/// Espera exponencial com equal jitter (`[limite/2, limite]`).
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Backoff {
    pub base_ms: u64,
    pub factor: f64,
    pub cap_ms: u64,
}

impl Default for Backoff {
    fn default() -> Self {
        Self {
            base_ms: 500,
            factor: 2.0,
            cap_ms: 10_000,
        }
    }
}

impl Backoff {
    pub fn limit_ms(&self, attempt: u32) -> u64 {
        let exp = attempt.min(1024) as i32;
        let raw = self.base_ms as f64 * self.factor.max(1.0).powi(exp);
        if !raw.is_finite() || raw >= self.cap_ms as f64 {
            self.cap_ms
        } else {
            raw.round() as u64
        }
    }

    pub fn delay_ms(&self, attempt: u32, u: f64) -> u64 {
        let limit = self.limit_ms(attempt);
        let u = if u.is_nan() { 0.0 } else { u.clamp(0.0, 1.0) };
        let half = limit / 2;
        let jitter = ((limit - half) as f64 * u).floor() as u64;
        (half + jitter).min(limit)
    }
}

#[derive(Clone, Debug)]
pub struct DeepgramConfig {
    pub region: DeepgramRegion,
    /// Apenas para servidor simulado local (`ws://127.0.0.1:...` ou `ws://localhost:...`) em testes.
    pub endpoint_override: Option<String>,
    pub language: String,
    pub multichannel: bool,
    pub diarize: bool,
    pub interim_results: bool,
    pub endpointing_ms: u32,
    pub utterance_end_ms: u32,
    pub smart_format: bool,
    pub mip_opt_out: bool,
    pub recovery_rate: f64,
    pub keepalive_ms: u64,
    /// Limite de segurança do buffer de reconexão em amostras por canal (padrão: 60 s).
    pub max_buffer_samples: u64,
    pub backoff: Backoff,
    pub max_reconnect_attempts: u32,
    pub close_timeout_ms: u64,
}

impl Default for DeepgramConfig {
    fn default() -> Self {
        Self {
            region: DeepgramRegion::Us,
            endpoint_override: None,
            language: "pt-BR".into(),
            multichannel: true,
            diarize: false,
            interim_results: true,
            endpointing_ms: 300,
            utterance_end_ms: 1000,
            smart_format: true,
            mip_opt_out: true,
            recovery_rate: MAX_RECOVERY_RATE,
            keepalive_ms: 5_000,
            max_buffer_samples: u64::from(SAMPLE_RATE_16K) * 60,
            backoff: Backoff::default(),
            max_reconnect_attempts: 8,
            close_timeout_ms: 10_000,
        }
    }
}

fn percent_encode(v: &str) -> String {
    v.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

fn validate_local_endpoint(raw: &str) -> Result<&str, DeepgramError> {
    let uri: tokio_tungstenite::tungstenite::http::Uri =
        raw.parse().map_err(|_| DeepgramError::InvalidEndpoint)?;
    if uri.scheme_str() != Some("ws") {
        return Err(DeepgramError::InvalidEndpoint);
    }
    let authority = uri.authority().ok_or(DeepgramError::InvalidEndpoint)?;
    if authority.as_str().contains('@') {
        return Err(DeepgramError::InvalidEndpoint);
    }
    if !matches!(authority.host(), "127.0.0.1" | "localhost") {
        return Err(DeepgramError::InvalidEndpoint);
    }
    if authority.port_u16().is_none() || uri.query().is_some() {
        return Err(DeepgramError::InvalidEndpoint);
    }
    Ok(raw)
}

impl DeepgramConfig {
    pub fn channels(&self) -> u16 {
        if self.multichannel { 2 } else { 1 }
    }

    pub fn build_listen_url(&self) -> Result<String, DeepgramError> {
        if !self.recovery_rate.is_finite()
            || self.recovery_rate < 1.0
            || self.recovery_rate > MAX_RECOVERY_RATE
        {
            return Err(DeepgramError::InvalidConfig);
        }
        let base = match &self.endpoint_override {
            Some(url) => validate_local_endpoint(url)?,
            None => match self.region {
                DeepgramRegion::Us => URL_US,
                DeepgramRegion::Eu => URL_EU,
            },
        };

        let channels = self.channels();
        let mut q: Vec<(&str, String)> = vec![
            ("model", "nova-3".into()),
            ("language", self.language.clone()),
            ("encoding", "linear16".into()),
            ("sample_rate", SAMPLE_RATE_16K.to_string()),
            ("channels", channels.to_string()),
        ];
        if self.multichannel {
            q.push(("multichannel", "true".into()));
        }
        if self.diarize {
            // `diarize=true` está obsoleto; no streaming usa-se `diarize_model=latest`.
            q.push(("diarize_model", "latest".into()));
        }
        if self.interim_results {
            q.push(("interim_results", "true".into()));
            let u = self.utterance_end_ms.clamp(1000, 5000);
            q.push(("utterance_end_ms", u.to_string()));
        }
        q.push(("endpointing", self.endpointing_ms.max(10).to_string()));
        if self.smart_format {
            q.push(("smart_format", "true".into()));
        }
        if self.mip_opt_out {
            q.push(("mip_opt_out", "true".into()));
        }
        let query = q
            .iter()
            .map(|(k, v)| format!("{k}={}", percent_encode(v)))
            .collect::<Vec<_>>()
            .join("&");
        Ok(format!("{base}?{query}"))
    }
}

// ---------------------------------------------------------------------------
// Intercalador de canais (f32 mono -> i16 intercalado 2ch/1ch)

fn f32_to_i16(s: f32) -> i16 {
    if !s.is_finite() {
        return 0;
    }
    (s.clamp(-1.0, 1.0) * 32_767.0).round() as i16
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub struct PcmFrame {
    /// Posição da primeira amostra (por canal) na linha do tempo da reunião.
    pub start_sample: u64,
    /// Amostras intercaladas (`channels * samples_per_channel`).
    pub samples: Vec<i16>,
}

impl PcmFrame {
    pub fn samples_per_channel(&self, channels: u16) -> u64 {
        (self.samples.len() / usize::from(channels.max(1))) as u64
    }

    pub fn end_sample(&self, channels: u16) -> u64 {
        self.start_sample + self.samples_per_channel(channels)
    }

    pub fn to_le_bytes(&self) -> Vec<u8> {
        let mut out = Vec::with_capacity(self.samples.len() * 2);
        for s in &self.samples {
            out.extend_from_slice(&s.to_le_bytes());
        }
        out
    }
}

/// Alinha microfone (canal 0) e sistema (canal 1) em quadros PCM 16-bit contíguos.
pub struct AudioInterleaver {
    channels: u16,
    frame_samples: usize,
    emitted_until: u64,
    ch0: VecDeque<i16>,
    ch0_end: u64,
    ch1: VecDeque<i16>,
    ch1_end: u64,
}

impl AudioInterleaver {
    pub fn new(channels: u16, frame_samples: usize) -> Self {
        assert!(channels == 1 || channels == 2);
        assert!(frame_samples > 0);
        Self {
            channels,
            frame_samples,
            emitted_until: 0,
            ch0: VecDeque::new(),
            ch0_end: 0,
            ch1: VecDeque::new(),
            ch1_end: 0,
        }
    }

    pub fn push(&mut self, source: AudioSource, start_sample: u64, samples: &[f32]) {
        if samples.is_empty() {
            return;
        }
        let target_ch = match (self.channels, source) {
            (1, _) => 0,
            (2, AudioSource::Microphone) => 0,
            (2, AudioSource::System) => 1,
            _ => 0,
        };
        let (buf, end) = if target_ch == 0 {
            (&mut self.ch0, &mut self.ch0_end)
        } else {
            (&mut self.ch1, &mut self.ch1_end)
        };
        if *end < self.emitted_until {
            *end = self.emitted_until;
        }
        let buf_start = *end - buf.len() as u64;
        if start_sample > *end {
            let pad = (start_sample - *end) as usize;
            buf.extend(std::iter::repeat_n(0i16, pad));
            *end = start_sample;
        }
        let skip = (*end).saturating_sub(start_sample) as usize;
        if start_sample < buf_start {
            // Amostras anteriores ao que já foi emitido são descartadas.
        }
        if skip < samples.len() {
            for &s in &samples[skip..] {
                buf.push_back(f32_to_i16(s));
            }
            *end += (samples.len() - skip) as u64;
        }
    }

    /// Emite todos os quadros prontos sem bloquear indefinidamente num canal calado.
    pub fn drain_ready(&mut self) -> Vec<PcmFrame> {
        let mut out = Vec::new();
        loop {
            let ready = if self.channels == 1 {
                self.ch0.len() >= self.frame_samples
            } else {
                let both_ready =
                    self.ch0.len() >= self.frame_samples && self.ch1.len() >= self.frame_samples;
                let max_len = self.ch0.len().max(self.ch1.len());
                both_ready || max_len >= MAX_CHANNEL_SKEW_SAMPLES
            };
            if !ready {
                break;
            }
            out.push(self.take_frame(self.frame_samples));
        }
        out
    }

    /// Emite o restante pendente no encerramento.
    pub fn flush(&mut self) -> Vec<PcmFrame> {
        let mut out = Vec::new();
        while !self.ch0.is_empty() || !self.ch1.is_empty() {
            let remaining = self.ch0.len().max(self.ch1.len()).min(self.frame_samples);
            out.push(self.take_frame(remaining));
        }
        out
    }

    fn take_frame(&mut self, count: usize) -> PcmFrame {
        let start_sample = self.emitted_until;
        let mut interleaved = Vec::with_capacity(count * usize::from(self.channels));
        if self.channels == 1 {
            for _ in 0..count {
                interleaved.push(self.ch0.pop_front().unwrap_or(0));
            }
        } else {
            for _ in 0..count {
                interleaved.push(self.ch0.pop_front().unwrap_or(0));
                interleaved.push(self.ch1.pop_front().unwrap_or(0));
            }
        }
        self.emitted_until += count as u64;
        if self.ch0_end < self.emitted_until {
            self.ch0_end = self.emitted_until;
        }
        if self.ch1_end < self.emitted_until {
            self.ch1_end = self.emitted_until;
        }
        PcmFrame {
            start_sample,
            samples: interleaved,
        }
    }
}

// ---------------------------------------------------------------------------
// Buffer de reconexão limitado (INV-03 quando estoura)

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct NetworkDropRange {
    pub start_ms: u64,
    pub duration_ms: u64,
}

#[derive(Debug)]
pub struct ReconnectBuffer {
    channels: u16,
    max_samples: u64,
    frames: VecDeque<PcmFrame>,
    cursor: usize,
    buffered_samples: u64,
    produced_until: u64,
}

impl ReconnectBuffer {
    pub fn new(channels: u16, max_samples: u64) -> Self {
        Self {
            channels: channels.max(1),
            max_samples: max_samples.max(FRAME_SAMPLES as u64),
            frames: VecDeque::new(),
            cursor: 0,
            buffered_samples: 0,
            produced_until: 0,
        }
    }

    /// Adiciona quadro ao buffer. Se estourar o limite de memória, descarta os quadros
    /// mais antigos ainda não confirmados e devolve o intervalo perdido (INV-03).
    pub fn push(&mut self, frame: PcmFrame) -> Option<NetworkDropRange> {
        let len = frame.samples_per_channel(self.channels);
        self.produced_until = self.produced_until.max(frame.end_sample(self.channels));
        self.buffered_samples += len;
        self.frames.push_back(frame);

        let mut drop_start: Option<u64> = None;
        let mut drop_end: u64 = 0;
        while self.buffered_samples > self.max_samples && self.frames.len() > 1 {
            if let Some(evicted) = self.frames.pop_front() {
                let ev_len = evicted.samples_per_channel(self.channels);
                self.buffered_samples = self.buffered_samples.saturating_sub(ev_len);
                self.cursor = self.cursor.saturating_sub(1);
                drop_start.get_or_insert(evicted.start_sample);
                drop_end = evicted.end_sample(self.channels);
            }
        }
        drop_start.map(|start| {
            let start_ms = samples_to_ms(start);
            let end_ms = samples_to_ms(drop_end);
            NetworkDropRange {
                start_ms,
                duration_ms: end_ms.saturating_sub(start_ms).max(1),
            }
        })
    }

    pub fn next_to_send(&mut self) -> Option<&PcmFrame> {
        let f = self.frames.get(self.cursor)?;
        self.cursor += 1;
        Some(f)
    }

    pub fn has_pending_to_send(&self) -> bool {
        self.cursor < self.frames.len()
    }

    pub fn pending_to_send_samples(&self) -> u64 {
        self.frames
            .iter()
            .skip(self.cursor)
            .map(|f| f.samples_per_channel(self.channels))
            .sum()
    }

    pub fn buffered_samples(&self) -> u64 {
        self.buffered_samples
    }

    /// Descarta quadros já enviados e cobertos por finais confirmados até `confirmed_ms`.
    pub fn confirm_ms(&mut self, confirmed_ms: u64) {
        let confirmed_samples = ms_to_samples(confirmed_ms);
        while self.cursor > 0 {
            match self.frames.front() {
                Some(f) if f.end_sample(self.channels) <= confirmed_samples => {
                    let len = f.samples_per_channel(self.channels);
                    self.frames.pop_front();
                    self.cursor -= 1;
                    self.buffered_samples = self.buffered_samples.saturating_sub(len);
                }
                _ => break,
            }
        }
    }

    /// Prepara reconexão: volta o cursor ao primeiro quadro não confirmado e devolve o
    /// offset temporal (ms) onde a nova conexão começa.
    pub fn reconnect(&mut self) -> u64 {
        self.cursor = 0;
        self.current_offset_ms()
    }

    pub fn current_offset_ms(&self) -> u64 {
        let start = self
            .frames
            .front()
            .map(|f| f.start_sample)
            .unwrap_or(self.produced_until);
        samples_to_ms(start)
    }
}

fn samples_to_ms(samples: u64) -> u64 {
    (samples * 1000) / u64::from(SAMPLE_RATE_16K)
}

fn ms_to_samples(ms: u64) -> u64 {
    (ms * u64::from(SAMPLE_RATE_16K)) / 1000
}

// ---------------------------------------------------------------------------
// Protocolo Deepgram + Montador monotônico por canal (INV-02)

#[derive(Clone, Debug, Deserialize)]
struct DgWord {
    word: String,
    start: f64,
    end: f64,
    #[serde(default)]
    punctuated_word: Option<String>,
    #[serde(default)]
    speaker: Option<u32>,
}

#[derive(Clone, Debug, Deserialize)]
struct DgAlternative {
    #[serde(default)]
    transcript: String,
    #[serde(default)]
    words: Vec<DgWord>,
}

#[derive(Clone, Debug, Deserialize)]
struct DgChannel {
    #[serde(default)]
    alternatives: Vec<DgAlternative>,
}

#[derive(Clone, Debug, Deserialize)]
struct DgResults {
    #[serde(default)]
    channel_index: Vec<usize>,
    start: f64,
    duration: f64,
    #[serde(default)]
    is_final: bool,
    channel: DgChannel,
}

#[derive(Clone, Debug, Deserialize)]
#[serde(tag = "type")]
enum ServerMessage {
    Results(DgResults),
    Metadata,
    UtteranceEnd,
    SpeechStarted,
    Error,
    #[serde(other)]
    Other,
}

#[derive(Clone, Debug, PartialEq, Eq)]
pub enum AssemblerEvent {
    Partial(TranscriptSegment),
    Final(TranscriptSegment),
}

/// Converte mensagens `Results` em segmentos absolutos monotônicos por canal (INV-02).
pub struct TranscriptAssembler {
    channels: usize,
    diarize: bool,
    frontier_ms: Vec<u64>,
    seen_channel: Vec<bool>,
}

impl TranscriptAssembler {
    pub fn new(channels: usize, diarize: bool) -> Self {
        let ch = channels.clamp(1, 2);
        Self {
            channels: ch,
            diarize,
            frontier_ms: vec![0; ch],
            seen_channel: vec![false; ch],
        }
    }

    /// Menor fronteira entre os canais que já reportaram finais (evita que um canal
    /// silencioso prenda a confirmação em zero e cause `network_drop` falso).
    pub fn confirmed_frontier_ms(&self) -> u64 {
        self.frontier_ms
            .iter()
            .zip(self.seen_channel.iter())
            .filter_map(|(&f, &seen)| seen.then_some(f))
            .min()
            .unwrap_or(0)
    }

    pub fn min_frontier_ms(&self) -> u64 {
        self.frontier_ms.iter().copied().min().unwrap_or(0)
    }

    pub fn frontier_ms(&self, channel: usize) -> u64 {
        self.frontier_ms.get(channel).copied().unwrap_or(0)
    }

    fn channel_source(channel: usize) -> AudioSource {
        if channel == 1 {
            AudioSource::System
        } else {
            AudioSource::Microphone
        }
    }

    pub fn ingest_json(&mut self, raw: &str, connection_offset_ms: u64) -> Option<AssemblerEvent> {
        let msg: ServerMessage = serde_json::from_str(raw).ok()?;
        match msg {
            ServerMessage::Results(res) => self.ingest_results(&res, connection_offset_ms),
            _ => None,
        }
    }

    fn ingest_results(
        &mut self,
        res: &DgResults,
        connection_offset_ms: u64,
    ) -> Option<AssemblerEvent> {
        let ch = res.channel_index.first().copied().unwrap_or(0);
        if ch >= self.channels {
            return None;
        }
        let start_rel_ms = if res.start.is_finite() && res.start >= 0.0 {
            (res.start * 1000.0).round() as u64
        } else {
            0
        };
        let dur_ms = if res.duration.is_finite() && res.duration >= 0.0 {
            (res.duration * 1000.0).round() as u64
        } else {
            0
        };
        let abs_start = connection_offset_ms.saturating_add(start_rel_ms);
        let abs_end = abs_start.saturating_add(dur_ms);
        let frontier = self.frontier_ms[ch];
        let source = Self::channel_source(ch);
        let alt = res.channel.alternatives.first();

        if !res.is_final {
            let text = alt.map(|a| a.transcript.trim()).unwrap_or("");
            if text.is_empty() {
                return None;
            }
            let start_ms = abs_start.max(frontier);
            let end_ms = abs_end.max(start_ms);
            let speaker_id = if self.diarize {
                alt.and_then(|a| a.words.iter().find_map(|w| w.speaker))
                    .map(|s| format!("Falante {}", s + 1))
            } else {
                None
            };
            return Some(AssemblerEvent::Partial(TranscriptSegment {
                id: format!("partial-{ch}"),
                start_ms,
                end_ms,
                text: text.to_owned(),
                source,
                is_final: false,
                speaker_id,
            }));
        }

        // Resultado final: avança a fronteira monotônica mesmo em silêncio.
        let prev_frontier = self.frontier_ms[ch];
        self.seen_channel[ch] = true;
        self.frontier_ms[ch] = prev_frontier.max(abs_end);

        let alt = alt?;

        if !alt.words.is_empty() {
            let mut kept: Vec<&DgWord> = Vec::new();
            for w in &alt.words {
                let ws = if w.start.is_finite() && w.start >= 0.0 {
                    connection_offset_ms.saturating_add((w.start * 1000.0).round() as u64)
                } else {
                    abs_start
                };
                let we = if w.end.is_finite() && w.end >= 0.0 {
                    connection_offset_ms.saturating_add((w.end * 1000.0).round() as u64)
                } else {
                    abs_end
                };
                let mid = ws.saturating_add(we.max(ws)) / 2;
                if mid >= prev_frontier {
                    kept.push(w);
                }
            }
            if kept.is_empty() {
                return None;
            }
            let first_start = kept
                .first()
                .map(|w| {
                    if w.start.is_finite() && w.start >= 0.0 {
                        connection_offset_ms.saturating_add((w.start * 1000.0).round() as u64)
                    } else {
                        abs_start
                    }
                })
                .unwrap_or(abs_start);
            let last_end = kept
                .last()
                .map(|w| {
                    if w.end.is_finite() && w.end >= 0.0 {
                        connection_offset_ms.saturating_add((w.end * 1000.0).round() as u64)
                    } else {
                        abs_end
                    }
                })
                .unwrap_or(abs_end);
            let start_ms = first_start.max(prev_frontier);
            let end_ms = last_end.max(start_ms);
            self.frontier_ms[ch] = self.frontier_ms[ch].max(end_ms);

            let text = kept
                .iter()
                .map(|w| w.punctuated_word.as_deref().unwrap_or(&w.word))
                .collect::<Vec<_>>()
                .join(" ");
            let text = text.trim();
            if text.is_empty() {
                return None;
            }
            let speaker_id = if self.diarize {
                kept.iter()
                    .find_map(|w| w.speaker)
                    .map(|s| format!("Falante {}", s + 1))
            } else {
                None
            };
            return Some(AssemblerEvent::Final(TranscriptSegment {
                id: uuid::Uuid::now_v7().to_string(),
                start_ms,
                end_ms,
                text: text.to_owned(),
                source,
                is_final: true,
                speaker_id,
            }));
        }

        // Sem palavras detalhadas: usa o transcript se o segmento avança além da fronteira.
        let text = alt.transcript.trim();
        if text.is_empty() || abs_end <= prev_frontier {
            return None;
        }
        let start_ms = abs_start.max(prev_frontier);
        let end_ms = abs_end.max(start_ms);
        Some(AssemblerEvent::Final(TranscriptSegment {
            id: uuid::Uuid::now_v7().to_string(),
            start_ms,
            end_ms,
            text: text.to_owned(),
            source,
            is_final: true,
            speaker_id: None,
        }))
    }
}

// ---------------------------------------------------------------------------
// Runner assíncrono de streaming

pub struct StreamAudioChunk {
    pub source: AudioSource,
    pub start_sample: u64,
    pub samples: Vec<f32>,
}

pub trait DeepgramCallbacks {
    fn on_final(&mut self, segment: TranscriptSegment) -> Result<(), FailureStage>;
    fn on_partial(&mut self, segment: TranscriptSegment);
    fn on_gap(&mut self, gap: CaptureGap) -> Result<(), FailureStage>;
    fn on_reconnecting(&mut self, reconnecting: bool);
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct DeepgramRunOutcome {
    pub billable_duration_ms: u64,
    pub reconnects: u32,
    pub failure: Option<FailureStage>,
}

type WsStream = WebSocketStream<MaybeTlsStream<TcpStream>>;

enum ConnectOutcome {
    Connected(Box<WsStream>),
    Retryable,
    Permanent,
}

async fn connect_ws(url: &str, api_key: &ApiKey) -> ConnectOutcome {
    let Ok(mut req) = url.into_client_request() else {
        return ConnectOutcome::Permanent;
    };
    let Ok(mut header) = HeaderValue::from_str(&format!("Token {}", api_key.as_str())) else {
        return ConnectOutcome::Permanent;
    };
    header.set_sensitive(true);
    req.headers_mut().insert("authorization", header);

    #[allow(deprecated)]
    let _ = rustls::crypto::ring::default_provider().install_default();
    match timeout(
        Duration::from_secs(10),
        tokio_tungstenite::connect_async(req),
    )
    .await
    {
        Ok(Ok((ws, _resp))) => ConnectOutcome::Connected(Box::new(ws)),
        Ok(Err(tungstenite::Error::Http(resp))) => {
            let status = resp.status().as_u16();
            if matches!(status, 400..=404) {
                ConnectOutcome::Permanent
            } else {
                ConnectOutcome::Retryable
            }
        }
        Ok(Err(_)) | Err(_) => ConnectOutcome::Retryable,
    }
}

struct XorShift64(u64);
impl XorShift64 {
    fn next_unit(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }
}

/// Executa o loop de streaming da Deepgram até o canal de áudio fechar (ou erro definitivo).
pub fn run_deepgram_stream(
    cfg: &DeepgramConfig,
    api_key: &ApiKey,
    audio_rx: Receiver<StreamAudioChunk>,
    callbacks: &mut dyn DeepgramCallbacks,
    logger: &Logger,
) -> DeepgramRunOutcome {
    let url = match cfg.build_listen_url() {
        Ok(u) => u,
        Err(e) => {
            logger.error(
                "deepgram.invalid_config",
                &[("code", LogValue::Code(e.code()))],
            );
            return DeepgramRunOutcome {
                billable_duration_ms: 0,
                reconnects: 0,
                failure: Some(FailureStage::Transcription),
            };
        }
    };

    let rt = match tokio::runtime::Builder::new_current_thread()
        .enable_all()
        .build()
    {
        Ok(rt) => rt,
        Err(_) => {
            logger.error("deepgram.runtime_failed", &[]);
            return DeepgramRunOutcome {
                billable_duration_ms: 0,
                reconnects: 0,
                failure: Some(FailureStage::Transcription),
            };
        }
    };

    rt.block_on(run_async(cfg, &url, api_key, audio_rx, callbacks, logger))
}

fn drain_audio_into_buffer(
    audio_rx: &Receiver<StreamAudioChunk>,
    interleaver: &mut AudioInterleaver,
    buffer: &mut ReconnectBuffer,
    callbacks: &mut dyn DeepgramCallbacks,
    logger: &Logger,
    audio_closed: &mut bool,
    failure: &mut Option<FailureStage>,
) {
    if *audio_closed {
        return;
    }
    loop {
        match audio_rx.try_recv() {
            Ok(chunk) => {
                interleaver.push(chunk.source, chunk.start_sample, &chunk.samples);
                for frame in interleaver.drain_ready() {
                    if let Some(drop_range) = buffer.push(frame) {
                        record_network_drop(drop_range, callbacks, logger, failure);
                    }
                }
            }
            Err(std::sync::mpsc::TryRecvError::Empty) => break,
            Err(std::sync::mpsc::TryRecvError::Disconnected) => {
                *audio_closed = true;
                for frame in interleaver.flush() {
                    if let Some(drop_range) = buffer.push(frame) {
                        record_network_drop(drop_range, callbacks, logger, failure);
                    }
                }
                break;
            }
        }
    }
}

fn record_network_drop(
    range: NetworkDropRange,
    callbacks: &mut dyn DeepgramCallbacks,
    logger: &Logger,
    failure: &mut Option<FailureStage>,
) {
    let gap = CaptureGap {
        id: uuid::Uuid::now_v7().to_string(),
        kind: CaptureGapKind::NetworkDrop,
        source: AudioSource::System,
        start_ms: range.start_ms,
        duration_ms: range.duration_ms,
        reason: "reconnect_buffer_overflow".into(),
    };
    logger.warn(
        "deepgram.network_drop",
        &[
            ("start_ms", LogValue::U64(gap.start_ms)),
            ("duration_ms", LogValue::U64(gap.duration_ms)),
        ],
    );
    if let Err(stage) = callbacks.on_gap(gap) {
        failure.get_or_insert(stage);
    }
}

async fn run_async(
    cfg: &DeepgramConfig,
    url: &str,
    api_key: &ApiKey,
    audio_rx: Receiver<StreamAudioChunk>,
    callbacks: &mut dyn DeepgramCallbacks,
    logger: &Logger,
) -> DeepgramRunOutcome {
    let channels = cfg.channels();
    let mut interleaver = AudioInterleaver::new(channels, FRAME_SAMPLES);
    let mut buffer = ReconnectBuffer::new(channels, cfg.max_buffer_samples);
    let mut assembler = TranscriptAssembler::new(usize::from(channels), cfg.diarize);
    let mut rng = XorShift64(0x9E37_79B9_7F4A_7C15);

    let mut audio_closed = false;
    let mut failure: Option<FailureStage> = None;
    let mut billable_channel_samples: u64 = 0;
    let mut reconnects: u32 = 0;
    let mut attempt: u32 = 0;
    let mut has_connected_once = false;

    let min_frame_interval = Duration::from_secs_f64(
        (FRAME_SAMPLES as f64 / f64::from(SAMPLE_RATE_16K)) / cfg.recovery_rate,
    );
    let keepalive_interval = Duration::from_millis(cfg.keepalive_ms.max(500));

    loop {
        drain_audio_into_buffer(
            &audio_rx,
            &mut interleaver,
            &mut buffer,
            callbacks,
            logger,
            &mut audio_closed,
            &mut failure,
        );

        let mut ws = match connect_ws(url, api_key).await {
            ConnectOutcome::Connected(ws) => {
                if has_connected_once {
                    reconnects += 1;
                    callbacks.on_reconnecting(false);
                }
                has_connected_once = true;
                attempt = 0;
                ws
            }
            ConnectOutcome::Permanent => {
                callbacks.on_reconnecting(false);
                logger.error(
                    "deepgram.handshake_permanent",
                    &[(
                        "code",
                        LogValue::Code(DeepgramError::PermanentHandshake.code()),
                    )],
                );
                failure.get_or_insert(FailureStage::Transcription);
                break;
            }
            ConnectOutcome::Retryable => {
                if attempt >= cfg.max_reconnect_attempts {
                    callbacks.on_reconnecting(false);
                    logger.error(
                        "deepgram.reconnect_exhausted",
                        &[("attempts", LogValue::U64(u64::from(attempt)))],
                    );
                    failure.get_or_insert(FailureStage::Transcription);
                    break;
                }
                callbacks.on_reconnecting(true);
                let delay = cfg.backoff.delay_ms(attempt, rng.next_unit());
                attempt += 1;
                logger.warn(
                    "deepgram.reconnecting",
                    &[
                        ("attempt", LogValue::U64(u64::from(attempt))),
                        ("delay_ms", LogValue::U64(delay)),
                    ],
                );
                let deadline = Instant::now() + Duration::from_millis(delay);
                while Instant::now() < deadline {
                    drain_audio_into_buffer(
                        &audio_rx,
                        &mut interleaver,
                        &mut buffer,
                        callbacks,
                        logger,
                        &mut audio_closed,
                        &mut failure,
                    );
                    sleep(Duration::from_millis(20)).await;
                }
                continue;
            }
        };

        let connection_offset_ms = buffer.current_offset_ms();
        let mut last_send = Instant::now();
        let mut last_frame_sent = Instant::now() - min_frame_interval;
        let mut close_sent = false;
        let mut received_metadata_after_close = false;
        let mut close_deadline: Option<Instant> = None;
        let mut dropped = false;

        loop {
            drain_audio_into_buffer(
                &audio_rx,
                &mut interleaver,
                &mut buffer,
                callbacks,
                logger,
                &mut audio_closed,
                &mut failure,
            );

            // Envia quadros pendentes respeitando o ritmo máximo de recuperação (<= 1,2x).
            if buffer.has_pending_to_send() && last_frame_sent.elapsed() >= min_frame_interval {
                if let Some(frame) = buffer.next_to_send() {
                    let frame_samples = frame.samples_per_channel(channels);
                    let bytes = frame.to_le_bytes();
                    if ws.send(Message::Binary(bytes.into())).await.is_err() {
                        dropped = true;
                        break;
                    }
                    billable_channel_samples += frame_samples * u64::from(channels);
                    last_send = Instant::now();
                    last_frame_sent = Instant::now();
                }
            } else if audio_closed && !buffer.has_pending_to_send() && !close_sent {
                if ws
                    .send(Message::Text(CLOSE_STREAM_MSG.into()))
                    .await
                    .is_err()
                {
                    dropped = true;
                    break;
                }
                close_sent = true;
                close_deadline = Some(Instant::now() + Duration::from_millis(cfg.close_timeout_ms));
                last_send = Instant::now();
            } else if !close_sent && last_send.elapsed() >= keepalive_interval {
                if ws.send(Message::Text(KEEPALIVE_MSG.into())).await.is_err() {
                    dropped = true;
                    break;
                }
                last_send = Instant::now();
            }

            if let Some(dl) = close_deadline
                && Instant::now() >= dl
            {
                let _ = ws.close(None).await;
                break;
            }

            // Lê respostas do servidor com timeout curto para continuar drenando áudio.
            match timeout(Duration::from_millis(15), ws.next()).await {
                Err(_) => continue,
                Ok(None) => {
                    if !close_sent {
                        dropped = true;
                    }
                    break;
                }
                Ok(Some(Err(_))) => {
                    if !close_sent {
                        dropped = true;
                    }
                    break;
                }
                Ok(Some(Ok(Message::Text(txt)))) => {
                    let s = txt.as_str();
                    if let Ok(ServerMessage::Metadata) = serde_json::from_str::<ServerMessage>(s) {
                        if close_sent {
                            received_metadata_after_close = true;
                            let _ = ws.close(None).await;
                            break;
                        }
                        continue;
                    }
                    if let Ok(ServerMessage::Error) = serde_json::from_str::<ServerMessage>(s) {
                        logger.warn("deepgram.server_error", &[]);
                        dropped = true;
                        break;
                    }
                    if let Some(ev) = assembler.ingest_json(s, connection_offset_ms) {
                        match ev {
                            AssemblerEvent::Partial(seg) => callbacks.on_partial(seg),
                            AssemblerEvent::Final(seg) => {
                                if let Err(stage) = callbacks.on_final(seg) {
                                    failure.get_or_insert(stage);
                                }
                            }
                        }
                    }
                    buffer.confirm_ms(assembler.confirmed_frontier_ms());
                }
                Ok(Some(Ok(Message::Close(_)))) => {
                    if !close_sent {
                        dropped = true;
                    }
                    break;
                }
                Ok(Some(Ok(_))) => {}
            }
        }

        if close_sent && !received_metadata_after_close {
            logger.error("deepgram.incomplete_close", &[]);
            failure.get_or_insert(FailureStage::Transcription);
            break;
        }

        if dropped {
            buffer.reconnect();
            continue;
        }
        break;
    }

    callbacks.on_reconnecting(false);
    let billable_duration_ms = samples_to_ms(billable_channel_samples);
    DeepgramRunOutcome {
        billable_duration_ms,
        reconnects,
        failure,
    }
}
