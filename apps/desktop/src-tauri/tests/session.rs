//! Gravação ponta a ponta sem hardware: backend de áudio falso (no lugar do WASAPI),
//! motor de STT falso (no lugar do whisper-cli), SQLite real em disco e logger em
//! memória. Cobre o ciclo `draft → recording ⇄ paused → finalizing → transcribed`,
//! lacunas persistidas e emitidas (INV-03), descarte do áudio temporário (R1.6) e
//! ausência de texto transcrito nos logs (INV-12).

mod common;

use std::sync::atomic::{AtomicU64, Ordering};
use std::sync::{Arc, Mutex};

use common::{Fala, MotorFalso, audio};
use pauta_desktop::capture::level::SignalLevel;
use pauta_desktop::capture::timeline::Packet;
use pauta_desktop::capture::{AudioSource, CaptureGap, CaptureGapKind};
use pauta_desktop::logging::Logger;
use pauta_desktop::session::{
    AudioBackend, BackendError, CaptureSender, RawCaptureMsg, RecordingSession, SessionConfig,
    SessionObserver,
};
use pauta_desktop::state::{FailureStage, MeetingStatus, TranscriptionMode};
use pauta_desktop::storage::{Meeting, Storage};
use pauta_desktop::stt::TranscriptSegment;
use pauta_desktop::stt::live::WindowConfig;

/// Palavras que nunca podem aparecer em log.
const SIGILOSAS: [&str; 4] = ["demissão", "orçamento", "confidencial", "senhaforte"];

struct BackendFalso {
    tx: Arc<Mutex<Option<CaptureSender>>>,
    agora: Arc<AtomicU64>,
}

impl AudioBackend for BackendFalso {
    fn start(&mut self, tx: CaptureSender) -> Result<(), BackendError> {
        *self.tx.lock().unwrap() = Some(tx);
        Ok(())
    }
    fn stop(&mut self) {
        self.tx.lock().unwrap().take();
    }
    fn now_qpc_100ns(&self) -> u64 {
        self.agora.load(Ordering::SeqCst)
    }
}

#[derive(Default)]
struct Observador {
    status: Mutex<Vec<MeetingStatus>>,
    lacunas: Mutex<Vec<CaptureGap>>,
    segmentos: Mutex<Vec<TranscriptSegment>>,
    niveis: Mutex<usize>,
}

impl SessionObserver for Observador {
    fn on_status(&self, m: &Meeting) {
        self.status.lock().unwrap().push(m.status);
    }
    fn on_gap(&self, _meeting_id: &str, g: &CaptureGap) {
        self.lacunas.lock().unwrap().push(g.clone());
    }
    fn on_segments(&self, _meeting_id: &str, s: &[TranscriptSegment]) {
        self.segmentos.lock().unwrap().extend_from_slice(s);
    }
    fn on_level(&self, _source: AudioSource, _level: SignalLevel) {
        *self.niveis.lock().unwrap() += 1;
    }
}

/// Envia `amostras` (16 kHz mono) como pacotes de 10 ms a partir de `qpc_inicio`.
fn enviar(
    tx: &CaptureSender,
    fonte: AudioSource,
    amostras: &[f32],
    qpc_inicio: u64,
    descontinuidade_no_primeiro: bool,
) {
    for (i, bloco) in amostras.chunks(160).enumerate() {
        let packet = Packet {
            qpc_100ns: qpc_inicio + i as u64 * 100_000,
            frames: bloco.len() as u32,
            discontinuity: descontinuidade_no_primeiro && i == 0,
            ..Default::default()
        };
        tx.send(RawCaptureMsg::Packet {
            source: fonte,
            packet,
            samples: bloco.to_vec(),
            channels: 1,
            sample_rate: 16_000,
        });
    }
}

struct Cenario {
    resultado: Meeting,
    storage: Arc<Mutex<Storage>>,
    observador: Arc<Observador>,
    logs: Vec<String>,
    temp: tempfile::TempDir,
    _dir: tempfile::TempDir,
}

fn gravar(modo: TranscriptionMode, falhar_na_chamada: Option<usize>) -> Cenario {
    let dir = tempfile::tempdir().unwrap();
    let temp = tempfile::tempdir().unwrap();
    let storage = Arc::new(Mutex::new(
        Storage::open(&dir.path().join("pauta.sqlite3")).unwrap(),
    ));
    let meeting = storage
        .lock()
        .unwrap()
        .create_meeting("Reunião de diretoria", modo)
        .unwrap();
    let observador = Arc::new(Observador::default());
    let (logger, sink) = Logger::memory();
    let slot = Arc::new(Mutex::new(None));
    let agora = Arc::new(AtomicU64::new(0));
    let backend = BackendFalso {
        tx: slot.clone(),
        agora: agora.clone(),
    };
    let motor = MotorFalso {
        falhar_na_chamada,
        vocabulario: &SIGILOSAS,
        ..Default::default()
    };
    let cfg = SessionConfig {
        meeting_id: meeting.id.clone(),
        mode: modo,
        temp_root: temp.path().to_path_buf(),
        window: WindowConfig::default(),
        gap_tolerance_100ns: 20_000,
    };
    let mut sessao = RecordingSession::start(
        cfg,
        Box::new(backend),
        Box::new(motor),
        storage.clone(),
        observador.clone(),
        logger,
    )
    .expect("sessão inicia");
    assert_eq!(
        storage
            .lock()
            .unwrap()
            .meeting(&meeting.id)
            .unwrap()
            .unwrap()
            .status,
        MeetingStatus::Recording
    );

    let tx = slot
        .lock()
        .unwrap()
        .clone()
        .expect("backend recebeu o canal");
    // Primeiro período: 0–20 s. Microfone fala "demissão" e "orçamento"; o sistema fala
    // "confidencial" e perde 300 ms com DATA_DISCONTINUITY aos 12 s.
    let mic = audio(
        &[
            Fala {
                k: 0,
                inicio_ms: 2_000,
                fim_ms: 2_600,
            },
            Fala {
                k: 1,
                inicio_ms: 15_000,
                fim_ms: 15_700,
            },
        ],
        20_000,
    );
    enviar(&tx, AudioSource::Microphone, &mic, 0, false);
    let sis = audio(
        &[Fala {
            k: 2,
            inicio_ms: 5_000,
            fim_ms: 5_800,
        }],
        20_000,
    );
    enviar(&tx, AudioSource::System, &sis[..12_000 * 16], 0, false);
    enviar(
        &tx,
        AudioSource::System,
        &sis[(12_300 * 16)..],
        123_000_000,
        true,
    );

    agora.store(200_000_000, Ordering::SeqCst);
    assert_eq!(sessao.pause().unwrap().status, MeetingStatus::Paused);
    agora.store(300_000_000, Ordering::SeqCst);
    assert_eq!(sessao.resume().unwrap().status, MeetingStatus::Recording);

    // Segundo período: 30–45 s de relógio (20–35 s da reunião). "senhaforte" no microfone.
    let mic2 = audio(
        &[Fala {
            k: 3,
            inicio_ms: 4_000,
            fim_ms: 4_600,
        }],
        15_000,
    );
    enviar(&tx, AudioSource::Microphone, &mic2, 300_000_000, false);
    agora.store(450_000_000, Ordering::SeqCst);
    drop(tx);

    let finalizando = sessao.begin_stop().unwrap();
    assert_eq!(finalizando.status, MeetingStatus::Finalizing);
    let resultado = sessao.wait().unwrap();
    Cenario {
        resultado,
        storage,
        observador,
        logs: sink.lines(),
        temp,
        _dir: dir,
    }
}

fn conferir_sucesso(c: &Cenario) {
    assert_eq!(c.resultado.status, MeetingStatus::Transcribed);
    assert_eq!(
        c.resultado.duration_ms, 35_000,
        "duração sem contar a pausa"
    );

    let d = c
        .storage
        .lock()
        .unwrap()
        .meeting_detail(&c.resultado.id)
        .unwrap()
        .unwrap();
    let por_fonte = |f: AudioSource| -> Vec<(String, u64)> {
        d.segments
            .iter()
            .filter(|s| s.source == f)
            .map(|s| (s.text.clone(), s.start_ms))
            .collect()
    };
    assert_eq!(
        por_fonte(AudioSource::Microphone),
        vec![
            ("demissão".to_string(), 2_000),
            ("orçamento".to_string(), 15_000),
            ("senhaforte".to_string(), 24_000)
        ]
    );
    assert_eq!(
        por_fonte(AudioSource::System),
        vec![("confidencial".to_string(), 5_000)]
    );
    for s in &d.segments {
        assert!(s.start_ms <= s.end_ms);
    }

    // INV-03: a lacuna foi persistida e emitida para a UI.
    assert_eq!(d.gaps.len(), 1);
    let g = &d.gaps[0];
    assert_eq!(
        (g.kind, g.source, g.start_ms, g.duration_ms),
        (
            CaptureGapKind::Discontinuity,
            AudioSource::System,
            12_000,
            300
        )
    );
    assert_eq!(*c.observador.lacunas.lock().unwrap(), d.gaps);

    let status = c.observador.status.lock().unwrap().clone();
    assert_eq!(
        status,
        vec![
            MeetingStatus::Recording,
            MeetingStatus::Paused,
            MeetingStatus::Recording,
            MeetingStatus::Finalizing,
            MeetingStatus::Transcribed
        ]
    );
    assert_eq!(
        c.observador.segmentos.lock().unwrap().len(),
        d.segments.len()
    );
    assert!(*c.observador.niveis.lock().unwrap() > 0);
}

fn conferir_logs_e_temporarios(c: &Cenario) {
    assert!(!c.logs.is_empty(), "a sessão deveria registrar eventos");
    let tudo = c.logs.join("\n");
    for p in SIGILOSAS {
        assert!(!tudo.contains(p), "INV-12: \"{p}\" vazou nos logs:\n{tudo}");
    }
    assert!(
        !tudo.contains("Reunião de diretoria"),
        "título também não vai para o log"
    );
    let sobras: Vec<_> = std::fs::read_dir(c.temp.path()).unwrap().collect();
    assert!(
        sobras.is_empty(),
        "áudio temporário não foi descartado: {sobras:?}"
    );
}

#[test]
fn gravacao_ao_vivo_ponta_a_ponta() {
    let c = gravar(TranscriptionMode::Live, None);
    conferir_sucesso(&c);
    conferir_logs_e_temporarios(&c);
}

#[test]
fn gravacao_processada_ao_encerrar_ponta_a_ponta() {
    let c = gravar(TranscriptionMode::PostMeeting, None);
    conferir_sucesso(&c);
    conferir_logs_e_temporarios(&c);
}

#[test]
fn falha_do_motor_vira_failed_transcription_e_ainda_descarta_o_audio() {
    let c = gravar(TranscriptionMode::PostMeeting, Some(1));
    assert_eq!(c.resultado.status, MeetingStatus::Failed);
    assert_eq!(c.resultado.failed_stage, Some(FailureStage::Transcription));
    let d = c
        .storage
        .lock()
        .unwrap()
        .meeting_detail(&c.resultado.id)
        .unwrap()
        .unwrap();
    assert_eq!(
        d.gaps.len(),
        1,
        "as lacunas registradas antes da falha continuam salvas"
    );
    conferir_logs_e_temporarios(&c);
}
