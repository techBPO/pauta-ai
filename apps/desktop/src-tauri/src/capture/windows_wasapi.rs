//! Captura WASAPI no Windows (portada do spike S1, `spikes/001-captura-wasapi`).
//!
//! - Microfone escolhido pelo usuário e loopback da saída padrão em streams
//!   separados, cada um na própria thread, pedindo 48 kHz float ao motor
//!   (autoconvert); a normalização para 16 kHz mono e o alinhamento pelo QPC de
//!   cada pacote ficam na `StreamProcessor`, código puro e testado.
//! - O loopback segue a saída padrão: na troca (fone Bluetooth, outro dispositivo)
//!   o stream é reaberto e o primeiro pacote sai marcado como reabertura, o que vira
//!   lacuna `device_change`. Erro no stream (dispositivo removido, suspensão) vira
//!   `stream_drop` e o stream é reaberto em laço até voltar ou a sessão encerrar.
//! - Uma thread toca silêncio na saída padrão para o loopback receber pacotes
//!   contínuos (sem isso o motor não entrega nada quando nada toca, como medido no S1).

use std::sync::Arc;
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::thread::{self, JoinHandle};
use std::time::{Duration, Instant};

use serde::Serialize;
use wasapi::{
    AudioCaptureClient, AudioClient, Direction, Handle, Role, SampleType, StreamMode, WasapiError,
    WaveFormat, initialize_mta,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

use super::AudioSource;
use super::level::{self, SignalLevel};
use super::resample::to_mono;
use super::timeline::{Packet, ReopenCause};
use crate::session::{AudioBackend, BackendError, CaptureSender, RawCaptureMsg};

/// Taxa pedida ao motor (autoconvert); o processador decima para 16 kHz.
const CAPTURE_RATE: u32 = 48_000;
/// Buffer WASAPI: 200 ms, folga para não haver glitch (S1).
const BUFFER_100NS: i64 = 2_000_000;
const REOPEN_DELAY: Duration = Duration::from_millis(300);

/// QPC atual em unidades de 100 ns (a base dos timestamps do WASAPI).
pub fn qpc_now_100ns() -> u64 {
    let mut count = 0i64;
    let mut freq = 0i64;
    unsafe {
        let _ = QueryPerformanceCounter(&mut count);
        let _ = QueryPerformanceFrequency(&mut freq);
    }
    if freq <= 0 {
        return 0;
    }
    (count as u128 * 10_000_000u128 / freq as u128) as u64
}

fn backend_error(e: &WasapiError) -> BackendError {
    match e {
        WasapiError::DeviceNotFound(_) => BackendError {
            code: "device_not_found",
        },
        _ => BackendError {
            code: "wasapi_error",
        },
    }
}

/// Roda `f` numa thread própria com COM em MTA (a thread da UI do Tauri é STA).
fn with_mta<T: Send + 'static>(f: impl FnOnce() -> T + Send + 'static) -> Result<T, BackendError> {
    thread::spawn(move || {
        let _ = initialize_mta();
        f()
    })
    .join()
    .map_err(|_| BackendError {
        code: "wasapi_panic",
    })
}

/// Dispositivo de entrada para a seleção explícita na UI (R1.2).
#[derive(Clone, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct AudioDevice {
    pub id: String,
    pub name: String,
    pub is_default: bool,
}

/// Lista os microfones ativos, marcando o padrão.
pub fn list_input_devices() -> Result<Vec<AudioDevice>, BackendError> {
    with_mta(|| -> Result<Vec<AudioDevice>, WasapiError> {
        let enumr = wasapi::DeviceEnumerator::new()?;
        let default_id = enumr
            .get_default_device(Direction::Capture)
            .and_then(|d| d.get_id())
            .ok();
        let mut out = Vec::new();
        for dev in &enumr.get_device_collection(Direction::Capture)? {
            let dev = dev?;
            let id = dev.get_id()?;
            out.push(AudioDevice {
                is_default: Some(&id) == default_id.as_ref(),
                name: dev.get_friendlyname().unwrap_or_default(),
                id,
            });
        }
        Ok(out)
    })?
    .map_err(|e| backend_error(&e))
}

/// Mede o nível do microfone por `duration` (para não escolher um cabo virtual mudo).
pub fn measure_input_level(
    device_id: Option<String>,
    duration: Duration,
) -> Result<SignalLevel, BackendError> {
    with_mta(move || -> Result<SignalLevel, WasapiError> {
        let mut s = open_stream(AudioSource::Microphone, device_id.as_deref())?;
        s.client.start_stream()?;
        let started = Instant::now();
        let mut all = Vec::new();
        while started.elapsed() < duration {
            let _ = s.event.wait_for_event(100);
            while let Some((frames, info)) = read_packet(&mut s)? {
                if !info.flags.silent {
                    let bytes = &s.buffer[..frames as usize * s.channels * 4];
                    let samples: Vec<f32> = bytes
                        .as_chunks::<4>()
                        .0
                        .iter()
                        .map(|b| f32::from_le_bytes(*b))
                        .collect();
                    all.extend(to_mono(&samples, s.channels));
                } else {
                    all.extend(std::iter::repeat_n(0.0, frames as usize));
                }
            }
        }
        let _ = s.client.stop_stream();
        Ok(level::measure(&all))
    })?
    .map_err(|e| backend_error(&e))
}

struct OpenStream {
    client: AudioClient,
    capture: AudioCaptureClient,
    event: Handle,
    buffer: Vec<u8>,
    channels: usize,
    /// Id do endpoint aberto.
    id: String,
}

fn direction(source: AudioSource) -> Direction {
    match source {
        AudioSource::Microphone => Direction::Capture,
        // O loopback abre um endpoint de saída em modo captura.
        AudioSource::System => Direction::Render,
    }
}

fn open_stream(source: AudioSource, device_id: Option<&str>) -> Result<OpenStream, WasapiError> {
    let enumr = wasapi::DeviceEnumerator::new()?;
    let dev = match device_id {
        Some(id) => enumr.get_device(id)?,
        None => enumr.get_default_device(direction(source))?,
    };
    let id = dev.get_id()?;
    let mut client = dev.get_iaudioclient()?;
    let channels = client.get_mixformat()?.get_nchannels().max(1) as usize;
    let fmt = WaveFormat::new(
        32,
        32,
        SampleType::Float,
        CAPTURE_RATE as usize,
        channels,
        None,
    );
    client.initialize_client(
        &fmt,
        Direction::Capture,
        StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: BUFFER_100NS,
        },
        None,
    )?;
    let event = client.set_get_eventhandle()?;
    let capture = client.get_audiocaptureclient()?;
    let frames = client.get_buffer_size()? as usize;
    Ok(OpenStream {
        client,
        capture,
        event,
        buffer: vec![0u8; frames * fmt.get_blockalign() as usize],
        channels,
        id,
    })
}

fn read_packet(s: &mut OpenStream) -> Result<Option<(u32, wasapi::BufferInfo)>, WasapiError> {
    if s.capture.get_next_packet_size()?.unwrap_or(0) == 0 {
        return Ok(None);
    }
    let (frames, info) = s.capture.read_from_device(&mut s.buffer)?;
    Ok((frames > 0).then_some((frames, info)))
}

struct Shared {
    stop: AtomicBool,
    /// Incrementado a cada troca do padrão de saída (papel Console).
    render_generation: AtomicU64,
    /// Incrementado a cada troca do padrão de entrada (papel Console).
    capture_generation: AtomicU64,
}

impl Shared {
    fn generation(&self, d: Direction) -> &AtomicU64 {
        match d {
            Direction::Render => &self.render_generation,
            Direction::Capture => &self.capture_generation,
        }
    }
}

enum LoopEnd {
    Stop,
    DefaultChanged,
}

fn capture_loop(
    s: &mut OpenStream,
    source: AudioSource,
    follow_default: bool,
    mut generation_seen: u64,
    reopen: &mut Option<ReopenCause>,
    shared: &Shared,
    tx: &CaptureSender,
) -> Result<LoopEnd, WasapiError> {
    s.client.start_stream()?;
    let dir = direction(source);
    loop {
        if shared.stop.load(Ordering::Relaxed) {
            return Ok(LoopEnd::Stop);
        }
        let generation = shared.generation(dir).load(Ordering::SeqCst);
        if follow_default && generation != generation_seen {
            // O Windows manda várias notificações por troca: só reabre se o padrão
            // for mesmo outro dispositivo.
            let default = wasapi::DeviceEnumerator::new()?
                .get_default_device(dir)?
                .get_id()?;
            if default != s.id {
                return Ok(LoopEnd::DefaultChanged);
            }
            generation_seen = generation;
        }
        // Timeout não é erro: sem eventos quando nada toca.
        let _ = s.event.wait_for_event(100);
        while let Some((frames, info)) = read_packet(s)? {
            let bytes = &s.buffer[..frames as usize * s.channels * 4];
            let samples: Vec<f32> = bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|b| f32::from_le_bytes(*b))
                .collect();
            let packet = Packet {
                qpc_100ns: info.timestamp,
                device_position: info.index,
                frames,
                discontinuity: info.flags.data_discontinuity,
                silent: info.flags.silent,
                timestamp_error: info.flags.timestamp_error,
                reopen: reopen.take(),
            };
            let sent = tx.send(RawCaptureMsg::Packet {
                source,
                packet,
                samples,
                channels: s.channels,
                sample_rate: CAPTURE_RATE,
            });
            if sent.is_err() {
                // O mux não existe mais: a sessão já marcou a falha de captura.
                return Ok(LoopEnd::Stop);
            }
        }
    }
}

fn capture_thread(
    source: AudioSource,
    device_id: Option<String>,
    shared: Arc<Shared>,
    tx: CaptureSender,
) {
    let _ = initialize_mta();
    let dir = direction(source);
    let follow_default = device_id.is_none();
    let mut reopen: Option<ReopenCause> = None;
    let mut lost_reported = false;
    let mut opened_once = false;
    while !shared.stop.load(Ordering::Relaxed) {
        let generation_seen = shared.generation(dir).load(Ordering::SeqCst);
        let mut s = match open_stream(source, device_id.as_deref()) {
            Ok(s) => s,
            Err(_) => {
                if opened_once && !lost_reported {
                    reopen = Some(ReopenCause::StreamError);
                    if tx
                        .send(RawCaptureMsg::StreamLost {
                            source,
                            cause: ReopenCause::StreamError,
                        })
                        .is_err()
                    {
                        break;
                    }
                    lost_reported = true;
                }
                thread::sleep(REOPEN_DELAY);
                continue;
            }
        };
        opened_once = true;
        lost_reported = false;
        let r = capture_loop(
            &mut s,
            source,
            follow_default,
            generation_seen,
            &mut reopen,
            &shared,
            &tx,
        );
        let _ = s.client.stop_stream();
        match r {
            Ok(LoopEnd::Stop) => break,
            Ok(LoopEnd::DefaultChanged) => reopen = Some(ReopenCause::DeviceChange),
            Err(_) => {
                reopen = Some(ReopenCause::StreamError);
                if tx
                    .send(RawCaptureMsg::StreamLost {
                        source,
                        cause: ReopenCause::StreamError,
                    })
                    .is_err()
                {
                    break;
                }
                lost_reported = true;
                thread::sleep(REOPEN_DELAY);
            }
        }
    }
}

/// Toca silêncio na saída padrão para o loopback receber pacotes contínuos.
fn keep_output_alive_thread(shared: Arc<Shared>) {
    let _ = initialize_mta();
    while !shared.stop.load(Ordering::Relaxed) {
        let mut generation_seen = shared.render_generation.load(Ordering::SeqCst);
        let r = (|| -> Result<(), WasapiError> {
            let enumr = wasapi::DeviceEnumerator::new()?;
            let dev = enumr.get_default_device(Direction::Render)?;
            let id = dev.get_id()?;
            let mut client = dev.get_iaudioclient()?;
            let fmt = WaveFormat::new(32, 32, SampleType::Float, CAPTURE_RATE as usize, 2, None);
            client.initialize_client(
                &fmt,
                Direction::Render,
                StreamMode::EventsShared {
                    autoconvert: true,
                    buffer_duration_hns: 1_000_000,
                },
                None,
            )?;
            let event = client.set_get_eventhandle()?;
            let render = client.get_audiorenderclient()?;
            let zeros = vec![0u8; client.get_buffer_size()? as usize * 8];
            client.start_stream()?;
            while !shared.stop.load(Ordering::Relaxed) {
                let generation = shared.render_generation.load(Ordering::SeqCst);
                if generation != generation_seen {
                    if enumr.get_default_device(Direction::Render)?.get_id()? != id {
                        break;
                    }
                    generation_seen = generation;
                }
                let free = client.get_available_space_in_frames()? as usize;
                render.write_to_device(&zeros[..free * 8], None)?;
                let _ = event.wait_for_event(100);
            }
            let _ = client.stop_stream();
            Ok(())
        })();
        if r.is_err() {
            thread::sleep(REOPEN_DELAY);
        }
    }
}

/// Registra as notificações de troca de dispositivo e as mantém até o encerramento
/// (o registro COM não é `Send`, então vive na própria thread).
fn notifications_thread(shared: Arc<Shared>) {
    let _ = initialize_mta();
    let Ok(enumr) = wasapi::DeviceEnumerator::new() else {
        return;
    };
    let mut cb = wasapi::DeviceEventCallbacks::new();
    let s = shared.clone();
    cb.set_default_device_callback(move |dir, role, _id| {
        if matches!(role, Role::Console) {
            s.generation(dir).fetch_add(1, Ordering::SeqCst);
        }
    });
    let _registration = enumr.register_notification_callback(cb);
    while !shared.stop.load(Ordering::Relaxed) {
        thread::sleep(Duration::from_millis(100));
    }
}

/// Backend de áudio da sessão de gravação no Windows.
pub struct WasapiBackend {
    microphone_id: Option<String>,
    shared: Arc<Shared>,
    threads: Vec<JoinHandle<()>>,
}

impl WasapiBackend {
    /// `microphone_id = None` usa o microfone padrão do Windows (e o segue).
    pub fn new(microphone_id: Option<String>) -> Self {
        Self {
            microphone_id,
            shared: Arc::new(Shared {
                stop: AtomicBool::new(false),
                render_generation: AtomicU64::new(0),
                capture_generation: AtomicU64::new(0),
            }),
            threads: Vec::new(),
        }
    }
}

impl AudioBackend for WasapiBackend {
    fn start(&mut self, tx: CaptureSender) -> Result<(), BackendError> {
        // Falha cedo se o microfone escolhido não existe mais.
        let mic = self.microphone_id.clone();
        with_mta(move || open_stream(AudioSource::Microphone, mic.as_deref()).map(|_| ()))?
            .map_err(|e| backend_error(&e))?;
        with_mta(|| open_stream(AudioSource::System, None).map(|_| ()))?
            .map_err(|e| backend_error(&e))?;

        let spawn = |name: &str, f: Box<dyn FnOnce() + Send>| {
            thread::Builder::new().name(name.into()).spawn(f)
        };
        let s = self.shared.clone();
        let t = tx.clone();
        let mic = self.microphone_id.clone();
        let handles = [
            spawn(
                "pauta-notificacoes",
                Box::new({
                    let s = s.clone();
                    move || notifications_thread(s)
                }),
            ),
            spawn(
                "pauta-saida",
                Box::new({
                    let s = s.clone();
                    move || keep_output_alive_thread(s)
                }),
            ),
            spawn(
                "pauta-microfone",
                Box::new({
                    let s = s.clone();
                    let t = t.clone();
                    move || capture_thread(AudioSource::Microphone, mic, s, t)
                }),
            ),
            spawn(
                "pauta-loopback",
                Box::new(move || capture_thread(AudioSource::System, None, s, t)),
            ),
        ];
        for h in handles {
            match h {
                Ok(h) => self.threads.push(h),
                Err(_) => {
                    self.stop();
                    return Err(BackendError {
                        code: "thread_spawn_failed",
                    });
                }
            }
        }
        Ok(())
    }

    fn stop(&mut self) {
        self.shared.stop.store(true, Ordering::SeqCst);
        for h in self.threads.drain(..) {
            let _ = h.join();
        }
    }

    fn now_qpc_100ns(&self) -> u64 {
        qpc_now_100ns()
    }
}

impl Drop for WasapiBackend {
    fn drop(&mut self) {
        self.stop();
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn qpc_e_monotonico() {
        let a = qpc_now_100ns();
        thread::sleep(Duration::from_millis(5));
        let b = qpc_now_100ns();
        assert!(b > a);
    }

    /// Precisa de um dispositivo de áudio real: `cargo test -- --ignored`.
    #[test]
    #[ignore]
    fn lista_microfones_reais() {
        let devices = list_input_devices().expect("WASAPI disponível");
        assert!(devices.iter().filter(|d| d.is_default).count() <= 1);
    }
}
