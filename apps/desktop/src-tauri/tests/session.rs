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
use pauta_desktop::capture::timeline::{Packet, ReopenCause};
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
    /// Simula um bug no mux: o evento de nível entra em panic na thread dele.
    panicar_no_nivel: bool,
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
        if self.panicar_no_nivel {
            panic!("mux derrubado de propósito pelo teste");
        }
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
        // Depois de uma falha do mux o envio devolve erro; os cenários de falha
        // conferem isso à parte.
        let _ = tx.send(RawCaptureMsg::Packet {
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
    /// Algum envio ao mux devolveu erro (canal desconectado).
    envio_recusado: bool,
    _dir: tempfile::TempDir,
}

/// Falhas injetadas num cenário.
#[derive(Default)]
struct Falhas {
    motor_na_chamada: Option<usize>,
    /// Gatilho no SQLite que recusa gravar lacunas.
    gravar_lacuna: bool,
    /// Gatilho no SQLite que recusa gravar segmentos.
    gravar_segmento: bool,
    /// Troca a pasta temporária da reunião por um arquivo: a remoção da pasta falha.
    remover_temporario: bool,
    /// Panic na thread do mux.
    panic_no_mux: bool,
}

fn recusar_insercao(db: &std::path::Path, tabela: &str) {
    let c = rusqlite::Connection::open(db).unwrap();
    c.execute_batch(&format!(
        "CREATE TRIGGER recusa_{tabela} BEFORE INSERT ON {tabela} \
         BEGIN SELECT RAISE(ABORT, 'falha injetada'); END;"
    ))
    .unwrap();
}

fn gravar(modo: TranscriptionMode, falhar_na_chamada: Option<usize>) -> Cenario {
    gravar_com(
        modo,
        Falhas {
            motor_na_chamada: falhar_na_chamada,
            ..Default::default()
        },
    )
}

fn gravar_com(modo: TranscriptionMode, falhas: Falhas) -> Cenario {
    let falhar_na_chamada = falhas.motor_na_chamada;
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
    let db = dir.path().join("pauta.sqlite3");
    if falhas.gravar_lacuna {
        recusar_insercao(&db, "capture_gaps");
    }
    if falhas.gravar_segmento {
        recusar_insercao(&db, "transcript_segments");
    }
    let observador = Arc::new(Observador {
        panicar_no_nivel: falhas.panic_no_mux,
        ..Default::default()
    });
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
    if falhas.remover_temporario {
        let pasta = temp.path().join(&meeting.id);
        std::fs::remove_dir_all(&pasta).unwrap();
        std::fs::write(&pasta, b"sobra").unwrap();
    }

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
    let mut envio_recusado = false;
    if falhas.panic_no_mux {
        // O mux morreu: o envio tem de acusar o canal fechado (não sumir em silêncio).
        let limite = std::time::Instant::now() + std::time::Duration::from_secs(10);
        while !envio_recusado && std::time::Instant::now() < limite {
            envio_recusado = tx
                .send(RawCaptureMsg::StreamLost {
                    source: AudioSource::Microphone,
                    cause: ReopenCause::DeviceChange,
                })
                .is_err();
            std::thread::yield_now();
        }
    }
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
        envio_recusado,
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

fn detalhe(c: &Cenario) -> pauta_desktop::storage::MeetingDetail {
    c.storage
        .lock()
        .unwrap()
        .meeting_detail(&c.resultado.id)
        .unwrap()
        .unwrap()
}

#[test]
fn lacuna_que_nao_foi_gravada_vira_failed_persistence_e_nunca_transcribed() {
    for modo in [TranscriptionMode::Live, TranscriptionMode::PostMeeting] {
        let c = gravar_com(
            modo,
            Falhas {
                gravar_lacuna: true,
                ..Default::default()
            },
        );
        assert_eq!(c.resultado.status, MeetingStatus::Failed, "{modo:?}");
        assert_eq!(c.resultado.failed_stage, Some(FailureStage::Persistence));
        assert!(detalhe(&c).gaps.is_empty());
        assert_eq!(
            *c.observador.status.lock().unwrap().last().unwrap(),
            MeetingStatus::Failed
        );
        conferir_logs_e_temporarios(&c);
    }
}

#[test]
fn segmento_que_nao_foi_gravado_vira_failed_persistence() {
    let c = gravar_com(
        TranscriptionMode::Live,
        Falhas {
            gravar_segmento: true,
            ..Default::default()
        },
    );
    assert_eq!(c.resultado.status, MeetingStatus::Failed);
    assert_eq!(c.resultado.failed_stage, Some(FailureStage::Persistence));
    conferir_logs_e_temporarios(&c);
}

#[test]
fn panic_no_mux_vira_failed_capture_e_o_envio_acusa_o_canal_fechado() {
    for modo in [TranscriptionMode::Live, TranscriptionMode::PostMeeting] {
        let c = gravar_com(
            modo,
            Falhas {
                panic_no_mux: true,
                ..Default::default()
            },
        );
        assert_eq!(c.resultado.status, MeetingStatus::Failed, "{modo:?}");
        assert_eq!(c.resultado.failed_stage, Some(FailureStage::Capture));
        assert!(
            c.envio_recusado,
            "envio a um mux morto tem de devolver erro"
        );
        assert!(c.logs.iter().any(|l| l.contains("capture.mux_failed")));
        conferir_logs_e_temporarios(&c);
    }
}

#[test]
fn falha_ao_apagar_o_audio_temporario_nao_vira_transcribed() {
    let c = gravar_com(
        TranscriptionMode::Live,
        Falhas {
            remover_temporario: true,
            ..Default::default()
        },
    );
    assert_eq!(c.resultado.status, MeetingStatus::Failed);
    assert_eq!(c.resultado.failed_stage, Some(FailureStage::Finalization));
    assert!(
        c.logs
            .iter()
            .any(|l| l.contains("session.temp_not_discarded"))
    );
    // A sobra continua no disco (a remoção falhou de verdade); o próximo início do
    // app a apaga com `cleanup_orphans`.
    assert_eq!(std::fs::read_dir(c.temp.path()).unwrap().count(), 1);
    assert_eq!(
        pauta_desktop::capture::temp::cleanup_orphans(c.temp.path()).unwrap(),
        1
    );
}
