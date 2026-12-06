//! Sessão de gravação: liga o backend de áudio (WASAPI no app, falso nos testes) à
//! linha do tempo, à transcrição e ao SQLite.
//!
//! Threads:
//! - **mux**: recebe os pacotes brutos dos dois streams, normaliza (16 kHz mono,
//!   QPC, pausas), registra e emite cada lacuna na hora (INV-03) e repassa o áudio;
//! - **transcrição**: no modo ao vivo roda as janelas assim que ficam prontas; no
//!   modo "processar ao encerrar" guarda o áudio em disco e transcreve tudo no fim.
//!   O áudio temporário é descartado no fim, com sucesso ou falha (R1.6).
//!
//! O status segue a máquina de estados (INV-06) via `Storage::apply_event`. Nada
//! sai da máquina (INV-04) e nenhum texto vai para o log (INV-12).

use std::collections::HashMap;
use std::path::PathBuf;
use std::sync::atomic::{AtomicBool, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex, MutexGuard};
use std::thread::{self, JoinHandle};

use crate::capture::level::SignalLevel;
use crate::capture::temp::TempAudio;
use crate::capture::timeline::{MeetingClock, Packet, ReopenCause, StreamProcessor};
use crate::capture::{AudioSource, CaptureGap};
use crate::logging::{LogValue, Logger};
use crate::secrets::ApiKey;
use crate::state::{FailureStage, MeetingEvent, TranscriptionMode};
use crate::storage::{Meeting, Storage, StorageError};
use crate::stt::deepgram::{
    DeepgramCallbacks, DeepgramConfig, StreamAudioChunk, run_deepgram_stream,
};
use crate::stt::live::{LiveTranscriber, WindowConfig};
use crate::stt::{SttEngine, TranscriptSegment};

/// O que o backend de áudio entrega.
pub enum RawCaptureMsg {
    Packet {
        source: AudioSource,
        packet: Packet,
        samples: Vec<f32>,
        channels: usize,
        sample_rate: u32,
    },
    /// O stream caiu; o próximo pacote é a reabertura.
    StreamLost {
        source: AudioSource,
        cause: ReopenCause,
    },
}

enum MuxMsg {
    Raw(RawCaptureMsg),
    Stop,
}

/// O mux não recebe mais áudio (sessão encerrada ou thread do mux morta).
#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("o canal de captura foi fechado")]
pub struct CaptureClosed;

/// Canal do backend para a sessão.
#[derive(Clone)]
pub struct CaptureSender {
    tx: Sender<MuxMsg>,
    /// `begin_stop` já pediu o fim: envio recusado depois disso é esperado.
    stopping: Arc<AtomicBool>,
    /// Um envio foi recusado com a sessão ainda gravando: áudio perdido.
    lost: Arc<AtomicBool>,
}

impl CaptureSender {
    /// Envia ao mux. Se o mux não existe mais, devolve `CaptureClosed`; quando isso
    /// acontece antes de a sessão pedir o fim, a captura é marcada como falha e a
    /// reunião termina em `failed(capture)`.
    pub fn send(&self, msg: RawCaptureMsg) -> Result<(), CaptureClosed> {
        self.tx.send(MuxMsg::Raw(msg)).map_err(|_| {
            if !self.stopping.load(Ordering::SeqCst) {
                self.lost.store(true, Ordering::SeqCst);
            }
            CaptureClosed
        })
    }
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("falha no dispositivo de áudio ({code})")]
pub struct BackendError {
    pub code: &'static str,
}

/// Fonte de áudio da sessão (WASAPI no Windows).
pub trait AudioBackend: Send {
    fn start(&mut self, tx: CaptureSender) -> Result<(), BackendError>;
    fn stop(&mut self);
    /// QPC atual em 100 ns (a mesma base dos timestamps dos pacotes).
    fn now_qpc_100ns(&self) -> u64;
}

/// Eventos para a UI. Todos com implementação vazia por padrão.
pub trait SessionObserver: Send + Sync {
    fn on_status(&self, _meeting: &Meeting) {}
    fn on_gap(&self, _meeting_id: &str, _gap: &CaptureGap) {}
    fn on_segments(&self, _meeting_id: &str, _segments: &[TranscriptSegment]) {}
    fn on_partial(&self, _meeting_id: &str, _segment: &TranscriptSegment) {}
    fn on_reconnecting(&self, _meeting_id: &str, _reconnecting: bool) {}
    fn on_level(&self, _source: AudioSource, _level: SignalLevel) {}
}

pub struct SessionConfig {
    pub meeting_id: String,
    pub mode: TranscriptionMode,
    /// Raiz do áudio temporário (uma pasta por reunião, apagada no fim).
    pub temp_root: PathBuf,
    pub window: WindowConfig,
    /// Tolerância do detector de lacunas (S1: 2 ms).
    pub gap_tolerance_100ns: u64,
}

#[derive(Debug, thiserror::Error)]
pub enum SessionError {
    #[error(transparent)]
    Storage(#[from] StorageError),
    #[error(transparent)]
    Backend(#[from] BackendError),
    #[error("erro de arquivo temporário ({0:?})")]
    Io(std::io::ErrorKind),
    #[error("a sessão já foi encerrada")]
    AlreadyStopped,
}

impl SessionError {
    pub fn code(&self) -> &'static str {
        match self {
            SessionError::Storage(e) => e.code(),
            SessionError::Backend(e) => e.code,
            SessionError::Io(_) => "io_error",
            SessionError::AlreadyStopped => "already_stopped",
        }
    }
}

/// Intervalo mínimo entre eventos de nível por fonte (100 ms a 16 kHz).
const LEVEL_EVERY_SAMPLES: u64 = 1_600;
/// Bloco de leitura do áudio guardado no modo "processar ao encerrar" (10 s).
const POST_MEETING_CHUNK: usize = 160_000;

fn lock(storage: &Mutex<Storage>) -> MutexGuard<'_, Storage> {
    storage.lock().unwrap_or_else(|e| e.into_inner())
}

pub struct RecordingSession {
    meeting_id: String,
    storage: Arc<Mutex<Storage>>,
    observer: Arc<dyn SessionObserver>,
    logger: Logger,
    backend: Box<dyn AudioBackend>,
    clock: Arc<Mutex<MeetingClock>>,
    mux_tx: Sender<MuxMsg>,
    mux: Option<JoinHandle<Option<FailureStage>>>,
    worker: Option<JoinHandle<Option<FailureStage>>>,
    stopped: bool,
    stopping: Arc<AtomicBool>,
    capture_lost: Arc<AtomicBool>,
}

impl RecordingSession {
    /// Leva a reunião de `draft` (ou `failed`, na retentativa) para `recording` e
    /// começa a capturar.
    pub fn start(
        cfg: SessionConfig,
        mut backend: Box<dyn AudioBackend>,
        engine: Box<dyn SttEngine>,
        storage: Arc<Mutex<Storage>>,
        observer: Arc<dyn SessionObserver>,
        logger: Logger,
    ) -> Result<Self, SessionError> {
        let temp = TempAudio::create(&cfg.temp_root, &cfg.meeting_id)
            .map_err(|e| SessionError::Io(e.kind()))?;
        let (mux_tx, mux_rx) = mpsc::channel();
        let (work_tx, work_rx) = mpsc::channel();
        let clock = Arc::new(Mutex::new(MeetingClock::default()));

        let current = lock(&storage)
            .meeting(&cfg.meeting_id)?
            .ok_or(StorageError::NotFound)?;
        let event = if current.status == crate::state::MeetingStatus::Failed {
            MeetingEvent::Retry
        } else {
            MeetingEvent::Start
        };
        let meeting = lock(&storage).apply_event(&cfg.meeting_id, event)?;
        clock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .start(backend.now_qpc_100ns());
        let stopping = Arc::new(AtomicBool::new(false));
        let capture_lost = Arc::new(AtomicBool::new(false));
        let sender = CaptureSender {
            tx: mux_tx.clone(),
            stopping: stopping.clone(),
            lost: capture_lost.clone(),
        };
        if let Err(e) = backend.start(sender) {
            let failed = lock(&storage)
                .apply_event(&cfg.meeting_id, MeetingEvent::Fail(FailureStage::Capture))?;
            observer.on_status(&failed);
            logger.error(
                "session.capture_failed",
                &[("code", LogValue::Code(e.code))],
            );
            return Err(e.into());
        }
        observer.on_status(&meeting);
        logger.info(
            "session.started",
            &[("mode", LogValue::Code(cfg.mode.as_str()))],
        );

        let mux = {
            let ctx = MuxContext {
                meeting_id: cfg.meeting_id.clone(),
                tolerance: cfg.gap_tolerance_100ns,
                clock: clock.clone(),
                storage: storage.clone(),
                observer: observer.clone(),
                logger: logger.clone(),
            };
            thread::Builder::new()
                .name("pauta-mux".into())
                .spawn(move || ctx.run(mux_rx, work_tx))
                .map_err(|e| SessionError::Io(e.kind()))?
        };
        let worker = {
            let ctx = WorkerContext {
                meeting_id: cfg.meeting_id.clone(),
                mode: cfg.mode,
                window: cfg.window,
                engine,
                temp,
                storage: storage.clone(),
                observer: observer.clone(),
                logger: logger.clone(),
            };
            thread::Builder::new()
                .name("pauta-stt".into())
                .spawn(move || ctx.run(work_rx))
                .map_err(|e| SessionError::Io(e.kind()))?
        };

        Ok(Self {
            meeting_id: cfg.meeting_id,
            storage,
            observer,
            logger,
            backend,
            clock,
            mux_tx,
            mux: Some(mux),
            worker: Some(worker),
            stopped: false,
            stopping,
            capture_lost,
        })
    }

    /// Inicia uma sessão em nuvem com Deepgram Nova-3 (Spec 003 — R2.2–R2.5).
    /// Só é chamada quando o usuário escolheu explicitamente `deepgram` (INV-04).
    pub fn start_deepgram(
        cfg: SessionConfig,
        mut backend: Box<dyn AudioBackend>,
        deepgram_cfg: DeepgramConfig,
        api_key: ApiKey,
        storage: Arc<Mutex<Storage>>,
        observer: Arc<dyn SessionObserver>,
        logger: Logger,
    ) -> Result<Self, SessionError> {
        let (mux_tx, mux_rx) = mpsc::channel();
        let (work_tx, work_rx) = mpsc::channel();
        let clock = Arc::new(Mutex::new(MeetingClock::default()));

        let current = lock(&storage)
            .meeting(&cfg.meeting_id)?
            .ok_or(StorageError::NotFound)?;
        let event = if current.status == crate::state::MeetingStatus::Failed {
            MeetingEvent::Retry
        } else {
            MeetingEvent::Start
        };
        let meeting = lock(&storage).apply_event(&cfg.meeting_id, event)?;
        clock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .start(backend.now_qpc_100ns());
        let stopping = Arc::new(AtomicBool::new(false));
        let capture_lost = Arc::new(AtomicBool::new(false));
        let sender = CaptureSender {
            tx: mux_tx.clone(),
            stopping: stopping.clone(),
            lost: capture_lost.clone(),
        };
        if let Err(e) = backend.start(sender) {
            let failed = lock(&storage)
                .apply_event(&cfg.meeting_id, MeetingEvent::Fail(FailureStage::Capture))?;
            observer.on_status(&failed);
            logger.error(
                "session.capture_failed",
                &[("code", LogValue::Code(e.code))],
            );
            return Err(e.into());
        }
        observer.on_status(&meeting);
        logger.info(
            "session.started",
            &[
                ("mode", LogValue::Code(cfg.mode.as_str())),
                ("provider", LogValue::Code("deepgram")),
            ],
        );

        let mux = {
            let ctx = MuxContext {
                meeting_id: cfg.meeting_id.clone(),
                tolerance: cfg.gap_tolerance_100ns,
                clock: clock.clone(),
                storage: storage.clone(),
                observer: observer.clone(),
                logger: logger.clone(),
            };
            thread::Builder::new()
                .name("pauta-mux".into())
                .spawn(move || ctx.run(mux_rx, work_tx))
                .map_err(|e| SessionError::Io(e.kind()))?
        };
        let worker = {
            let meeting_id = cfg.meeting_id.clone();
            let st = storage.clone();
            let obs = observer.clone();
            let log = logger.clone();
            thread::Builder::new()
                .name("pauta-deepgram".into())
                .spawn(move || {
                    let mut cb = DeepgramSessionCallbacks {
                        meeting_id: meeting_id.clone(),
                        storage: st.clone(),
                        observer: obs,
                        logger: log.clone(),
                    };
                    let outcome =
                        run_deepgram_stream(&deepgram_cfg, &api_key, work_rx, &mut cb, &log);
                    let mut failure = outcome.failure;
                    if let Err(e) =
                        lock(&st).set_billable_duration(&meeting_id, outcome.billable_duration_ms)
                    {
                        log.error(
                            "deepgram.billable_not_saved",
                            &[("code", LogValue::Code(e.code()))],
                        );
                        failure.get_or_insert(FailureStage::Persistence);
                    }
                    failure
                })
                .map_err(|e| SessionError::Io(e.kind()))?
        };

        Ok(Self {
            meeting_id: cfg.meeting_id,
            storage,
            observer,
            logger,
            backend,
            clock,
            mux_tx,
            mux: Some(mux),
            worker: Some(worker),
            stopped: false,
            stopping,
            capture_lost,
        })
    }

    pub fn meeting_id(&self) -> &str {
        &self.meeting_id
    }

    /// Duração gravada até agora (sem as pausas), para o cronômetro.
    pub fn elapsed_ms(&self) -> u64 {
        self.clock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .elapsed_ms(self.backend.now_qpc_100ns())
    }

    fn transition(&self, event: MeetingEvent) -> Result<Meeting, SessionError> {
        let mut s = lock(&self.storage);
        s.set_duration(&self.meeting_id, self.elapsed_ms())?;
        let m = s.apply_event(&self.meeting_id, event)?;
        drop(s);
        self.observer.on_status(&m);
        Ok(m)
    }

    pub fn pause(&self) -> Result<Meeting, SessionError> {
        if self.stopped {
            return Err(SessionError::AlreadyStopped);
        }
        let current = lock(&self.storage)
            .meeting(&self.meeting_id)?
            .ok_or(StorageError::NotFound)?;
        crate::state::MeetingState {
            status: current.status,
            failed_stage: current.failed_stage,
        }
        .apply(MeetingEvent::Pause)
        .map_err(StorageError::from)?;
        self.clock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pause(self.backend.now_qpc_100ns());
        let m = self.transition(MeetingEvent::Pause)?;
        self.logger.info(
            "session.paused",
            &[("duration_ms", LogValue::U64(m.duration_ms))],
        );
        Ok(m)
    }

    pub fn resume(&self) -> Result<Meeting, SessionError> {
        if self.stopped {
            return Err(SessionError::AlreadyStopped);
        }
        let m = lock(&self.storage).apply_event(&self.meeting_id, MeetingEvent::Resume)?;
        self.clock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .resume(self.backend.now_qpc_100ns());
        self.observer.on_status(&m);
        self.logger.info("session.resumed", &[]);
        Ok(m)
    }

    /// Para a captura e leva a reunião para `finalizing`; a transcrição do que falta
    /// continua em segundo plano até `wait`.
    pub fn begin_stop(&mut self) -> Result<Meeting, SessionError> {
        if self.stopped {
            return Err(SessionError::AlreadyStopped);
        }
        self.stopped = true;
        self.stopping.store(true, Ordering::SeqCst);
        self.backend.stop();
        let now = self.backend.now_qpc_100ns();
        self.clock
            .lock()
            .unwrap_or_else(|e| e.into_inner())
            .pause(now);
        if self.mux_tx.send(MuxMsg::Stop).is_err() {
            // O mux só sai depois do `Stop`: canal fechado aqui é mux morto.
            self.capture_lost.store(true, Ordering::SeqCst);
        }
        let m = self.transition(MeetingEvent::Finish)?;
        self.logger.info(
            "session.finalizing",
            &[("duration_ms", LogValue::U64(m.duration_ms))],
        );
        Ok(m)
    }

    /// Espera a transcrição terminar: `transcribed`, ou `failed` com a etapa.
    pub fn wait(mut self) -> Result<Meeting, SessionError> {
        if !self.stopped {
            self.begin_stop()?;
        }
        let mux = match self.mux.take().map(|h| h.join()) {
            Some(Ok(f)) => Ok(f),
            _ => Err(ThreadDied),
        };
        let capture_lost = self.capture_lost.load(Ordering::SeqCst);
        if mux.is_err() || capture_lost {
            self.logger.error(
                "capture.mux_failed",
                &[("panicked", LogValue::Bool(mux.is_err()))],
            );
        }
        let worker = match self.worker.take().map(|h| h.join()) {
            Some(Ok(f)) => Ok(f),
            _ => Err(ThreadDied),
        };
        let failure = settle(mux, capture_lost, worker);
        let event = match failure {
            None => MeetingEvent::CompleteTranscription,
            Some(stage) => MeetingEvent::Fail(stage),
        };
        let m = lock(&self.storage).apply_event(&self.meeting_id, event)?;
        self.observer.on_status(&m);
        match failure {
            None => self.logger.info(
                "session.transcribed",
                &[
                    ("duration_ms", LogValue::U64(m.duration_ms)),
                    ("final_count", LogValue::U64(m.segment_count)),
                ],
            ),
            Some(stage) => self.logger.error(
                "session.failed",
                &[("stage", LogValue::Code(stage.as_str()))],
            ),
        }
        Ok(m)
    }
}

impl Drop for RecordingSession {
    fn drop(&mut self) {
        if !self.stopped {
            self.stopping.store(true, Ordering::SeqCst);
            self.backend.stop();
            // Sessão abandonada sem `wait`: não há a quem reportar; o mux morto já
            // fechou o canal e não há o que parar.
            let _ = self.mux_tx.send(MuxMsg::Stop);
        }
    }
}

/// Uma thread da sessão entrou em panic.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
struct ThreadDied;

/// Etapa da falha final da sessão. Só devolve `None` (→ `transcribed`) quando o mux e
/// a transcrição terminaram sem erro e nenhum áudio foi recusado pelo canal: mux
/// morto ou envio recusado é falha de captura; panic na transcrição é falha de
/// transcrição. A captura tem precedência porque ela invalida tudo o que vem depois.
fn settle(
    mux: Result<Option<FailureStage>, ThreadDied>,
    capture_lost: bool,
    worker: Result<Option<FailureStage>, ThreadDied>,
) -> Option<FailureStage> {
    let mux = match mux {
        Err(ThreadDied) => Some(FailureStage::Capture),
        Ok(_) if capture_lost => Some(FailureStage::Capture),
        Ok(f) => f,
    };
    let worker = worker.unwrap_or(Some(FailureStage::Transcription));
    mux.or(worker)
}

struct DeepgramSessionCallbacks {
    meeting_id: String,
    storage: Arc<Mutex<Storage>>,
    observer: Arc<dyn SessionObserver>,
    logger: Logger,
}

impl DeepgramCallbacks for DeepgramSessionCallbacks {
    fn on_final(&mut self, segment: TranscriptSegment) -> Result<(), FailureStage> {
        let slice = [segment];
        lock(&self.storage)
            .save_segments(&self.meeting_id, &slice)
            .map_err(|e| {
                self.logger.error(
                    "stt.segments_not_saved",
                    &[("code", LogValue::Code(e.code()))],
                );
                FailureStage::Persistence
            })?;
        self.observer.on_segments(&self.meeting_id, &slice);
        Ok(())
    }

    fn on_partial(&mut self, segment: TranscriptSegment) {
        self.observer.on_partial(&self.meeting_id, &segment);
    }

    fn on_gap(&mut self, gap: CaptureGap) -> Result<(), FailureStage> {
        lock(&self.storage)
            .save_gap(&self.meeting_id, &gap)
            .map_err(|e| {
                self.logger.error(
                    "capture.gap_not_saved",
                    &[("code", LogValue::Code(e.code()))],
                );
                FailureStage::Persistence
            })?;
        self.observer.on_gap(&self.meeting_id, &gap);
        Ok(())
    }

    fn on_reconnecting(&mut self, reconnecting: bool) {
        self.observer
            .on_reconnecting(&self.meeting_id, reconnecting);
    }
}

struct MuxContext {
    meeting_id: String,
    tolerance: u64,
    clock: Arc<Mutex<MeetingClock>>,
    storage: Arc<Mutex<Storage>>,
    observer: Arc<dyn SessionObserver>,
    logger: Logger,
}

impl MuxContext {
    /// Persiste e emite as lacunas (INV-03). Lacuna não gravada é falha de
    /// persistência: a reunião não pode terminar `transcribed` sem ela.
    fn record_gaps(&self, gaps: &[CaptureGap], failure: &mut Option<FailureStage>) {
        for g in gaps {
            if let Err(e) = lock(&self.storage).save_gap(&self.meeting_id, g) {
                self.logger.error(
                    "capture.gap_not_saved",
                    &[("code", LogValue::Code(e.code()))],
                );
                failure.get_or_insert(FailureStage::Persistence);
            }
            self.observer.on_gap(&self.meeting_id, g);
            self.logger.warn(
                "capture.gap_recorded",
                &[
                    ("source", LogValue::Code(g.source.as_str())),
                    ("kind", LogValue::Code(g.kind.as_str())),
                    ("start_ms", LogValue::U64(g.start_ms)),
                    ("duration_ms", LogValue::U64(g.duration_ms)),
                ],
            );
        }
    }

    fn run(self, rx: Receiver<MuxMsg>, work_tx: Sender<StreamAudioChunk>) -> Option<FailureStage> {
        let mut failure: Option<FailureStage> = None;
        let mut worker_alive = true;
        let mut processors: HashMap<AudioSource, StreamProcessor> = HashMap::new();
        let mut level_due: HashMap<AudioSource, u64> = HashMap::new();
        let mut lost: HashMap<AudioSource, ReopenCause> = HashMap::new();
        while let Ok(msg) = rx.recv() {
            match msg {
                MuxMsg::Stop => break,
                MuxMsg::Raw(RawCaptureMsg::StreamLost { source, cause }) => {
                    self.logger.warn(
                        "capture.stream_lost",
                        &[("source", LogValue::Code(source.as_str()))],
                    );
                    match processors.get_mut(&source) {
                        Some(p) => p.notify_stream_lost(cause),
                        None => {
                            lost.insert(source, cause);
                        }
                    }
                }
                MuxMsg::Raw(RawCaptureMsg::Packet {
                    source,
                    packet,
                    samples,
                    channels,
                    sample_rate,
                }) => {
                    let p = match processors.entry(source) {
                        std::collections::hash_map::Entry::Occupied(e) => e.into_mut(),
                        std::collections::hash_map::Entry::Vacant(v) => {
                            match StreamProcessor::new(source, sample_rate, self.tolerance) {
                                Ok(mut p) => {
                                    if let Some(c) = lost.remove(&source) {
                                        p.notify_stream_lost(c);
                                    }
                                    v.insert(p)
                                }
                                Err(_) => {
                                    self.logger.error(
                                        "capture.unsupported_rate",
                                        &[("rate_hz", LogValue::U64(sample_rate as u64))],
                                    );
                                    continue;
                                }
                            }
                        }
                    };
                    if p.rate_hz() != sample_rate {
                        self.logger.error(
                            "capture.rate_changed",
                            &[("rate_hz", LogValue::U64(sample_rate as u64))],
                        );
                        continue;
                    }
                    let chunk = {
                        let clock = self.clock.lock().unwrap_or_else(|e| e.into_inner());
                        p.process(&packet, &samples, channels, &clock)
                    };
                    let Some(chunk) = chunk else { continue };
                    self.record_gaps(&chunk.gaps, &mut failure);
                    let end = chunk.start_sample + chunk.samples.len() as u64;
                    let due = level_due.entry(source).or_insert(0);
                    if end >= *due {
                        self.observer.on_level(source, chunk.level);
                        *due = end + LEVEL_EVERY_SAMPLES;
                    }
                    if worker_alive
                        && work_tx
                            .send(StreamAudioChunk {
                                source,
                                start_sample: chunk.start_sample,
                                samples: chunk.samples,
                            })
                            .is_err()
                    {
                        // A transcrição morreu; o `join` dela vira a falha da sessão.
                        worker_alive = false;
                        self.logger.error("capture.worker_gone", &[]);
                    }
                }
            }
        }
        for p in processors.values_mut() {
            let gaps = p.finish();
            self.record_gaps(&gaps, &mut failure);
        }
        // Fechar `work_tx` avisa a transcrição de que o áudio acabou.
        failure
    }
}

struct WorkerContext {
    meeting_id: String,
    mode: TranscriptionMode,
    window: WindowConfig,
    engine: Box<dyn SttEngine>,
    temp: TempAudio,
    storage: Arc<Mutex<Storage>>,
    observer: Arc<dyn SessionObserver>,
    logger: Logger,
}

impl WorkerContext {
    fn publish(&self, segments: &[TranscriptSegment]) -> Result<(), FailureStage> {
        if segments.is_empty() {
            return Ok(());
        }
        lock(&self.storage)
            .save_segments(&self.meeting_id, segments)
            .map_err(|e| {
                self.logger.error(
                    "stt.segments_not_saved",
                    &[("code", LogValue::Code(e.code()))],
                );
                FailureStage::Persistence
            })?;
        self.observer.on_segments(&self.meeting_id, segments);
        Ok(())
    }

    fn transcribe(&mut self, tr: &mut LiveTranscriber, finish: bool) -> Result<(), FailureStage> {
        let r = if finish {
            tr.finish(self.engine.as_mut())
        } else {
            tr.poll(self.engine.as_mut())
        };
        match r {
            Ok(segs) => self.publish(&segs),
            Err(e) => {
                self.logger.error(
                    "stt.window_failed",
                    &[
                        ("source", LogValue::Code(tr.source().as_str())),
                        ("code", LogValue::Code(e.code())),
                    ],
                );
                Err(FailureStage::Transcription)
            }
        }
    }

    fn run(mut self, rx: Receiver<StreamAudioChunk>) -> Option<FailureStage> {
        let mut trs: HashMap<AudioSource, LiveTranscriber> = AudioSource::ALL
            .into_iter()
            .map(|s| (s, LiveTranscriber::new(s, self.window)))
            .collect();
        let mut failure: Option<FailureStage> = None;
        let mut stored: HashMap<AudioSource, u64> = HashMap::new();

        while let Ok(StreamAudioChunk {
            source,
            start_sample,
            samples,
        }) = rx.recv()
        {
            match self.mode {
                TranscriptionMode::Live => {
                    if failure.is_some() {
                        continue;
                    }
                    let mut tr = trs.remove(&source).expect("um transcritor por fonte");
                    tr.push(start_sample, &samples);
                    failure = self.transcribe(&mut tr, false).err();
                    trs.insert(source, tr);
                }
                TranscriptionMode::PostMeeting => {
                    // Guarda contíguo: buraco vira silêncio.
                    let have = stored.entry(source).or_insert(0);
                    let mut data = Vec::new();
                    if start_sample > *have {
                        data.resize((start_sample - *have) as usize, 0.0);
                    }
                    let skip = have.saturating_sub(start_sample) as usize;
                    data.extend_from_slice(samples.get(skip..).unwrap_or(&[]));
                    *have += data.len() as u64;
                    if let Err(e) = self.temp.append(source, &data) {
                        self.logger.error(
                            "stt.temp_write_failed",
                            &[("io", LogValue::Code(io_code(e.kind())))],
                        );
                        failure.get_or_insert(FailureStage::Finalization);
                    }
                }
            }
        }

        for source in AudioSource::ALL {
            if failure.is_some() {
                break;
            }
            let mut tr = trs.remove(&source).expect("um transcritor por fonte");
            if self.mode == TranscriptionMode::PostMeeting {
                let total = self.temp.len_samples(source);
                let mut pos = 0u64;
                while pos < total && failure.is_none() {
                    match self.temp.read(source, pos, POST_MEETING_CHUNK) {
                        Ok(chunk) if !chunk.is_empty() => {
                            tr.push(pos, &chunk);
                            pos += chunk.len() as u64;
                            failure = self.transcribe(&mut tr, false).err();
                        }
                        Ok(_) => break,
                        Err(_) => failure = Some(FailureStage::Finalization),
                    }
                }
            }
            if failure.is_none() {
                failure = self.transcribe(&mut tr, true).err();
            }
        }

        let WorkerContext {
            mut temp, logger, ..
        } = self;
        if let Err(e) = temp.discard() {
            // O áudio continua no disco: a reunião não pode terminar `transcribed`.
            // O `Drop` tenta de novo e `cleanup_orphans` apaga a sobra na próxima
            // inicialização.
            logger.error(
                "session.temp_not_discarded",
                &[("io", LogValue::Code(io_code(e.kind())))],
            );
            failure.get_or_insert(FailureStage::Finalization);
        }
        failure
    }
}

pub(crate) fn io_code(kind: std::io::ErrorKind) -> &'static str {
    match kind {
        std::io::ErrorKind::NotFound => "not_found",
        std::io::ErrorKind::PermissionDenied => "permission_denied",
        std::io::ErrorKind::StorageFull => "storage_full",
        _ => "other",
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use proptest::prelude::*;

    fn stage() -> impl Strategy<Value = FailureStage> {
        prop::sample::select(FailureStage::ALL.to_vec())
    }

    fn outcome() -> impl Strategy<Value = Result<Option<FailureStage>, ThreadDied>> {
        prop_oneof![
            Just(Err(ThreadDied)),
            Just(Ok(None)),
            stage().prop_map(|s| Ok(Some(s))),
        ]
    }

    proptest! {
        /// Invariante dos achados do PR #18: a reunião só termina `transcribed`
        /// quando nenhuma parte da sessão falhou; mux morto ou envio recusado é
        /// sempre `failed(capture)`.
        #[test]
        fn transcribed_so_sem_nenhuma_falha(mux in outcome(), lost in any::<bool>(), worker in outcome()) {
            let r = settle(mux, lost, worker);
            let tudo_ok = mux == Ok(None) && !lost && worker == Ok(None);
            prop_assert_eq!(r.is_none(), tudo_ok);
            if mux.is_err() || lost {
                prop_assert_eq!(r, Some(FailureStage::Capture));
            }
            if let (Ok(Some(m)), false) = (mux, lost) {
                prop_assert_eq!(r, Some(m));
            }
        }
    }

    #[test]
    fn panic_na_transcricao_e_falha_de_transcricao() {
        assert_eq!(
            settle(Ok(None), false, Err(ThreadDied)),
            Some(FailureStage::Transcription)
        );
    }
}
