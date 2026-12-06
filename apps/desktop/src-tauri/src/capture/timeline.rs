//! Linha do tempo da captura: detector de lacunas (INV-03), relógio da reunião com
//! pausas e o processador de stream que entrega áudio 16 kHz mono contíguo e
//! monotônico (INV-02), alinhado pelo QPC de cada pacote (R1.1).
//!
//! O detector é o do spike S1 (`spikes/001-captura-wasapi/src/lacunas.rs`), com as
//! causas mapeadas para os tipos de lacuna do contrato (`CaptureGapKind`).

use super::level::{self, SignalLevel};
use super::resample::{Downsampler, to_mono};
use super::{AudioSource, CaptureGap, CaptureGapKind, SAMPLE_RATE_16K};

pub use super::resample::UnsupportedRate;

/// Unidades de 100 ns (a base dos timestamps QPC do WASAPI) por segundo.
pub const HNS_PER_SECOND: u64 = 10_000_000;

/// Por que o stream foi reaberto.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum ReopenCause {
    /// O dispositivo padrão mudou (fone Bluetooth conectado, troca de saída etc.).
    DeviceChange,
    /// O stream caiu com erro (dispositivo removido, suspensão do Windows).
    StreamError,
}

/// Um pacote entregue por `IAudioCaptureClient::GetBuffer`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Packet {
    /// QPC do primeiro quadro, em unidades de 100 ns.
    pub qpc_100ns: u64,
    /// Posição do dispositivo (em quadros) do primeiro quadro.
    pub device_position: u64,
    pub frames: u32,
    /// AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.
    pub discontinuity: bool,
    /// AUDCLNT_BUFFERFLAGS_SILENT.
    pub silent: bool,
    /// AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.
    pub timestamp_error: bool,
    /// Primeiro pacote depois de reabrir o stream.
    pub reopen: Option<ReopenCause>,
}

/// De onde veio a duração da lacuna.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum DurationSource {
    Qpc,
    /// TIMESTAMP_ERROR: QPC descartado, duração pela posição do dispositivo.
    DevicePosition,
    /// Reabertura com TIMESTAMP_ERROR: duração desconhecida (registrada mesmo assim).
    Unknown,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct DetectedGap {
    pub kind: CaptureGapKind,
    /// Código estável do motivo (vai para o SQLite e para a UI).
    pub reason: &'static str,
    /// Posição, na saída (quadros na taxa de captura), onde a lacuna começa.
    pub output_start_frame: u64,
    /// `qpc_real − qpc_esperado`; negativo quando o timestamp volta.
    pub duration_100ns: i64,
    /// Quadros de silêncio inseridos para manter o alinhamento com o QPC.
    pub zero_frames: u64,
    pub duration_source: DurationSource,
}

#[derive(Clone, Copy, Debug, Default)]
pub struct Decision {
    pub gap: Option<DetectedGap>,
    /// Quadros de zeros a escrever antes do pacote.
    pub zeros_before: u64,
    /// Posição, na saída, do primeiro quadro do pacote (já contando os zeros).
    pub output_start_frame: u64,
    /// Jitter deste pacote; `None` no primeiro.
    pub deviation_100ns: Option<i64>,
    /// QPC confiável do primeiro quadro (do pacote ou estimado pela posição).
    pub reference_qpc_100ns: Option<u64>,
}

/// Compara o QPC de cada pacote com o esperado pela contagem de quadros do anterior.
/// DATA_DISCONTINUITY e reabertura sempre viram registro (INV-03); com
/// TIMESTAMP_ERROR a duração sai da posição do dispositivo.
#[derive(Clone, Debug)]
pub struct GapDetector {
    rate_hz: u32,
    tolerance_100ns: u64,
    /// (QPC de referência do pacote anterior, quadros, posição do dispositivo).
    previous: Option<(Option<u64>, u32, u64)>,
    output_frames: u64,
}

impl GapDetector {
    pub fn new(rate_hz: u32, tolerance_100ns: u64) -> Self {
        Self {
            rate_hz,
            tolerance_100ns,
            previous: None,
            output_frames: 0,
        }
    }

    /// Esquece o pacote anterior (início de um novo período depois de uma pausa).
    pub fn reset_reference(&mut self) {
        self.previous = None;
    }

    pub fn output_frames(&self) -> u64 {
        self.output_frames
    }

    fn duration_100ns(&self, frames: i128) -> i128 {
        let rate = self.rate_hz as i128;
        let num = frames * HNS_PER_SECOND as i128;
        if num >= 0 {
            (num + rate / 2) / rate
        } else {
            (num - rate / 2) / rate
        }
    }

    pub fn process(&mut self, p: &Packet) -> Decision {
        let mut gap = None;
        let mut zeros = 0u64;
        let mut deviation = None;
        let mut reference = (!p.timestamp_error).then_some(p.qpc_100ns);
        if let Some((prev_qpc, prev_frames, prev_pos)) = self.previous {
            let expected = prev_qpc.map(|q| q as i128 + self.duration_100ns(prev_frames as i128));
            let reliable = !p.timestamp_error && expected.is_some();
            let expected_or_actual = expected.unwrap_or(p.qpc_100ns as i128);
            let (delta, missing, source) = if reliable {
                let delta = p.qpc_100ns as i128 - expected_or_actual;
                deviation = Some(delta as i64);
                let hns = HNS_PER_SECOND as i128;
                let q = if delta > 0 {
                    (delta * self.rate_hz as i128 + hns / 2) / hns
                } else {
                    0
                };
                (delta, q, DurationSource::Qpc)
            } else if p.reopen.is_some() {
                // Stream novo: a posição recomeça e o QPC não serve. Nada a medir.
                (0, 0, DurationSource::Unknown)
            } else {
                let dq = p.device_position as i128 - (prev_pos as i128 + prev_frames as i128);
                (
                    self.duration_100ns(dq),
                    dq.max(0),
                    DurationSource::DevicePosition,
                )
            };
            if p.timestamp_error && source == DurationSource::DevicePosition {
                reference = expected.map(|e| (e + delta).clamp(0, u64::MAX as i128) as u64);
            }
            let tol = self.tolerance_100ns as i128;
            let kind = match p.reopen {
                Some(ReopenCause::DeviceChange) => {
                    Some((CaptureGapKind::DeviceChange, "device_reopened"))
                }
                Some(ReopenCause::StreamError) => {
                    Some((CaptureGapKind::StreamDrop, "stream_reopened"))
                }
                None if delta > tol => Some(if p.discontinuity {
                    (CaptureGapKind::Discontinuity, "data_discontinuity")
                } else if p.timestamp_error {
                    (CaptureGapKind::TimestampError, "timestamp_error_flag")
                } else {
                    (CaptureGapKind::StreamDrop, "no_packets")
                }),
                None if delta < -tol => {
                    Some((CaptureGapKind::TimestampError, "timestamp_went_back"))
                }
                // Flag sem atraso mensurável: registra mesmo assim (INV-03).
                None if p.discontinuity => {
                    Some((CaptureGapKind::Discontinuity, "data_discontinuity"))
                }
                None => None,
            };
            if let Some((kind, reason)) = kind {
                zeros = missing as u64;
                gap = Some(DetectedGap {
                    kind,
                    reason,
                    output_start_frame: self.output_frames,
                    duration_100ns: delta as i64,
                    zero_frames: zeros,
                    duration_source: source,
                });
            }
        }
        self.output_frames += zeros;
        let start = self.output_frames;
        self.output_frames += p.frames as u64;
        self.previous = Some((reference, p.frames, p.device_position));
        Decision {
            gap,
            zeros_before: zeros,
            output_start_frame: start,
            deviation_100ns: deviation,
            reference_qpc_100ns: reference,
        }
    }
}

/// Período ativo de gravação (entre iniciar/retomar e pausar/encerrar).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
struct Period {
    start_qpc: u64,
    end_qpc: Option<u64>,
    /// Tempo da reunião (sem as pausas) no início do período.
    offset_100ns: u64,
}

/// Relógio da reunião: converte QPC em tempo da reunião descontando as pausas. Guarda
/// o histórico dos períodos, então um pacote capturado antes da pausa e processado
/// depois dela continua no lugar certo.
#[derive(Clone, Debug, Default)]
pub struct MeetingClock {
    periods: Vec<Period>,
}

impl MeetingClock {
    pub fn start(&mut self, qpc_100ns: u64) {
        self.periods = vec![Period {
            start_qpc: qpc_100ns,
            end_qpc: None,
            offset_100ns: 0,
        }];
    }

    pub fn pause(&mut self, qpc_100ns: u64) {
        if let Some(p) = self.periods.last_mut()
            && p.end_qpc.is_none()
        {
            p.end_qpc = Some(qpc_100ns.max(p.start_qpc));
        }
    }

    pub fn resume(&mut self, qpc_100ns: u64) {
        if let Some(&last) = self.periods.last()
            && let Some(end) = last.end_qpc
        {
            self.periods.push(Period {
                start_qpc: qpc_100ns.max(end),
                end_qpc: None,
                offset_100ns: last.offset_100ns + (end - last.start_qpc),
            });
        }
    }

    pub fn is_running(&self) -> bool {
        self.periods.last().is_some_and(|p| p.end_qpc.is_none())
    }

    /// Quantos períodos ativos já houve.
    pub fn period(&self) -> usize {
        self.periods.len()
    }

    /// Índice do período que contém o QPC; `None` se caiu numa pausa ou antes do início.
    pub fn period_index(&self, qpc_100ns: u64) -> Option<usize> {
        self.periods
            .iter()
            .rposition(|p| qpc_100ns >= p.start_qpc && p.end_qpc.is_none_or(|e| qpc_100ns < e))
    }

    /// Tempo da reunião (100 ns, sem as pausas) no QPC dado.
    pub fn meeting_100ns(&self, qpc_100ns: u64) -> Option<u64> {
        let p = self.periods[self.period_index(qpc_100ns)?];
        Some(p.offset_100ns + (qpc_100ns - p.start_qpc))
    }

    /// Duração gravada até `now` (para o cronômetro e a duração final).
    pub fn elapsed_ms(&self, now_qpc_100ns: u64) -> u64 {
        let Some(p) = self.periods.last() else {
            return 0;
        };
        let end = p.end_qpc.unwrap_or(now_qpc_100ns.max(p.start_qpc));
        (p.offset_100ns + (end - p.start_qpc)) / 10_000
    }
}

/// Bloco de áudio já normalizado, na linha do tempo da reunião.
#[derive(Clone, Debug)]
pub struct ProcessedChunk {
    pub source: AudioSource,
    /// Posição (amostras a 16 kHz desde o início da reunião) do primeiro elemento.
    pub start_sample: u64,
    /// 16 kHz mono; inclui os zeros das lacunas e o alinhamento do início do período.
    pub samples: Vec<f32>,
    pub gaps: Vec<CaptureGap>,
    pub level: SignalLevel,
}

/// Processa os pacotes de um stream: detector de lacunas + mono + 16 kHz + relógio.
///
/// Garante (INV-02) que os blocos saem contíguos (`start` do próximo = `start + len`
/// do anterior) e (INV-03) que toda lacuna detectada vira um `CaptureGap`.
pub struct StreamProcessor {
    source: AudioSource,
    detector: GapDetector,
    down: Downsampler,
    next_sample: u64,
    current_period: Option<usize>,
    /// QPC confiável do último pacote e quadros dele (para posicionar pacotes com
    /// TIMESTAMP_ERROR no relógio).
    last_reference: Option<(u64, u32)>,
    rate_hz: u32,
    pending_lost: Option<ReopenCause>,
}

impl StreamProcessor {
    pub fn new(
        source: AudioSource,
        rate_hz: u32,
        tolerance_100ns: u64,
    ) -> Result<Self, UnsupportedRate> {
        Ok(Self {
            source,
            detector: GapDetector::new(rate_hz, tolerance_100ns),
            down: Downsampler::new(rate_hz)?,
            next_sample: 0,
            current_period: None,
            last_reference: None,
            rate_hz,
            pending_lost: None,
        })
    }

    pub fn source(&self) -> AudioSource {
        self.source
    }

    pub fn rate_hz(&self) -> u32 {
        self.rate_hz
    }

    /// Próxima posição (amostras a 16 kHz) a ser escrita.
    pub fn next_sample(&self) -> u64 {
        self.next_sample
    }

    /// O backend perdeu o stream; o próximo pacote é tratado como reabertura e, se
    /// nenhum chegar até o encerramento, a lacuna é registrada em `finish`.
    pub fn notify_stream_lost(&mut self, cause: ReopenCause) {
        self.pending_lost = Some(cause);
    }

    fn gap(
        &self,
        kind: CaptureGapKind,
        reason: &'static str,
        at_sample: u64,
        duration_100ns: i64,
    ) -> CaptureGap {
        CaptureGap {
            id: uuid::Uuid::now_v7().to_string(),
            kind,
            source: self.source,
            start_ms: at_sample / (SAMPLE_RATE_16K as u64 / 1000),
            duration_ms: (duration_100ns.unsigned_abs() + 5_000) / 10_000,
            reason: reason.to_string(),
        }
    }

    /// Processa um pacote (`interleaved` com `channels` canais na taxa de captura).
    /// Devolve `None` se o pacote caiu numa pausa (o áudio da pausa é descartado).
    pub fn process(
        &mut self,
        packet: &Packet,
        interleaved: &[f32],
        channels: usize,
        clock: &MeetingClock,
    ) -> Option<ProcessedChunk> {
        let mut packet = *packet;
        if packet.reopen.is_none() {
            packet.reopen = self.pending_lost.take();
        } else {
            self.pending_lost = None;
        }
        // Pacote com TIMESTAMP_ERROR: posiciona no relógio pelo pacote anterior.
        let clock_qpc = match (packet.timestamp_error, self.last_reference) {
            (true, Some((q, f))) => q + (f as u64 * HNS_PER_SECOND) / self.rate_hz as u64,
            _ => packet.qpc_100ns,
        };
        let period = clock.period_index(clock_qpc)?;

        let start_sample = self.next_sample;
        let mut out = Vec::new();
        let mut gaps = Vec::new();
        if self.current_period != Some(period) {
            // Novo período (início ou retomada): alinha pelo QPC, sem lacuna; a
            // pausa e o silêncio antes do primeiro pacote não são perda de áudio.
            self.detector.reset_reference();
            self.down.reset();
            self.current_period = Some(period);
            if !packet.timestamp_error {
                let t = clock.meeting_100ns(clock_qpc).unwrap_or(0) as u128;
                let target = ((t * SAMPLE_RATE_16K as u128 + HNS_PER_SECOND as u128 / 2)
                    / HNS_PER_SECOND as u128) as u64;
                if target > self.next_sample {
                    out.resize((target - self.next_sample) as usize, 0.0);
                }
            }
            if let Some(cause) = packet.reopen {
                // Reaberto durante a pausa: registra, com duração desconhecida.
                let (kind, reason) = match cause {
                    ReopenCause::DeviceChange => (CaptureGapKind::DeviceChange, "device_reopened"),
                    ReopenCause::StreamError => (CaptureGapKind::StreamDrop, "stream_reopened"),
                };
                gaps.push(self.gap(kind, reason, start_sample + out.len() as u64, 0));
            }
        }

        let decision = self.detector.process(&packet);
        if let Some(g) = decision.gap {
            gaps.push(self.gap(
                g.kind,
                g.reason,
                start_sample + out.len() as u64,
                g.duration_100ns,
            ));
        }
        if decision.zeros_before > 0 {
            out.extend(self.down.process_zeros(decision.zeros_before));
        }
        if let Some(q) = decision.reference_qpc_100ns {
            self.last_reference = Some((q, packet.frames));
        }

        let usable = (packet.frames as usize * channels.max(1)).min(interleaved.len());
        let mono = if packet.silent {
            vec![0.0; packet.frames as usize]
        } else {
            to_mono(&interleaved[..usable], channels)
        };
        let level = level::measure(&mono);
        out.extend(self.down.process(&mono));
        self.next_sample += out.len() as u64;
        Some(ProcessedChunk {
            source: self.source,
            start_sample,
            samples: out,
            gaps,
            level,
        })
    }

    /// Encerramento: registra a perda de stream que nunca foi reaberta.
    pub fn finish(&mut self) -> Vec<CaptureGap> {
        match self.pending_lost.take() {
            Some(cause) => {
                let kind = match cause {
                    ReopenCause::DeviceChange => CaptureGapKind::DeviceChange,
                    ReopenCause::StreamError => CaptureGapKind::StreamDrop,
                };
                vec![self.gap(kind, "stream_lost", self.next_sample, 0)]
            }
            None => Vec::new(),
        }
    }
}
