//! Testes automatizados da integração Deepgram Nova-3 (Spec 003 — Fatia 2).
//!
//! Todos os testes rodam 100% offline contra um servidor WebSocket local simulado
//! (`127.0.0.1`) — nenhuma chamada à internet é feita (Spec 003, NEVER).

use std::sync::atomic::{AtomicUsize, Ordering};
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use pauta_desktop::capture::timeline::Packet;
use pauta_desktop::capture::{AudioSource, CaptureGap, CaptureGapKind, SAMPLE_RATE_16K};
use pauta_desktop::logging::{LogSink, Logger};
use pauta_desktop::secrets::ApiKey;
use pauta_desktop::session::{
    AudioBackend, BackendError, CaptureSender, RawCaptureMsg, RecordingSession, SessionConfig,
    SessionObserver,
};
use pauta_desktop::state::{FailureStage, MeetingStatus, TranscriptionMode};
use pauta_desktop::storage::{Meeting, Storage};
use pauta_desktop::stt::deepgram::{
    AssemblerEvent, Backoff, DeepgramConfig, DeepgramError, FRAME_SAMPLES, MAX_RECOVERY_RATE,
    PcmFrame, ReconnectBuffer, StreamAudioChunk, TranscriptAssembler, run_deepgram_stream,
};
use pauta_desktop::stt::live::WindowConfig;
use pauta_desktop::stt::{DeepgramRegion, SttProvider, TranscriptSegment};
use proptest::prelude::*;
use tokio::io::{AsyncReadExt, AsyncWriteExt};
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

struct MemoryLogSink {
    lines: Mutex<Vec<String>>,
}

impl MemoryLogSink {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            lines: Mutex::new(Vec::new()),
        })
    }

    fn all_text(&self) -> String {
        self.lines.lock().unwrap().join("\n")
    }
}

impl LogSink for MemoryLogSink {
    fn write_line(&self, line: &str) {
        self.lines.lock().unwrap().push(line.to_owned());
    }
}

struct RecordingObserver {
    partials: Mutex<Vec<TranscriptSegment>>,
    finals: Mutex<Vec<TranscriptSegment>>,
    gaps: Mutex<Vec<CaptureGap>>,
    reconnecting: Mutex<Vec<bool>>,
    statuses: Mutex<Vec<MeetingStatus>>,
}

impl RecordingObserver {
    fn new() -> Arc<Self> {
        Arc::new(Self {
            partials: Mutex::new(Vec::new()),
            finals: Mutex::new(Vec::new()),
            gaps: Mutex::new(Vec::new()),
            reconnecting: Mutex::new(Vec::new()),
            statuses: Mutex::new(Vec::new()),
        })
    }
}

impl SessionObserver for RecordingObserver {
    fn on_status(&self, meeting: &Meeting) {
        self.statuses.lock().unwrap().push(meeting.status);
    }
    fn on_gap(&self, _meeting_id: &str, gap: &CaptureGap) {
        self.gaps.lock().unwrap().push(gap.clone());
    }
    fn on_segments(&self, _meeting_id: &str, segments: &[TranscriptSegment]) {
        self.finals.lock().unwrap().extend_from_slice(segments);
    }
    fn on_partial(&self, _meeting_id: &str, segment: &TranscriptSegment) {
        self.partials.lock().unwrap().push(segment.clone());
    }
    fn on_reconnecting(&self, _meeting_id: &str, reconnecting: bool) {
        self.reconnecting.lock().unwrap().push(reconnecting);
    }
}

struct FakeAudioBackend {
    tx: Arc<Mutex<Option<CaptureSender>>>,
}

impl FakeAudioBackend {
    fn new() -> (Self, Arc<Mutex<Option<CaptureSender>>>) {
        let tx = Arc::new(Mutex::new(None));
        (Self { tx: tx.clone() }, tx)
    }
}

impl AudioBackend for FakeAudioBackend {
    fn start(&mut self, tx: CaptureSender) -> Result<(), BackendError> {
        *self.tx.lock().unwrap() = Some(tx);
        Ok(())
    }
    fn stop(&mut self) {
        *self.tx.lock().unwrap() = None;
    }
    fn now_qpc_100ns(&self) -> u64 {
        10_000_000
    }
}

#[test]
fn url_oficial_e_parametros_obrigatorios() {
    let us = DeepgramConfig::default().build_listen_url().unwrap();
    assert!(us.starts_with("wss://api.deepgram.com/v1/listen?"));
    assert!(us.contains("model=nova-3"));
    assert!(us.contains("language=pt-BR"));
    assert!(us.contains("encoding=linear16"));
    assert!(us.contains("sample_rate=16000"));
    assert!(us.contains("channels=2"));
    assert!(us.contains("multichannel=true"));
    assert!(us.contains("mip_opt_out=true"));
    assert!(!us.contains("diarize=true"));
    assert!(!us.contains("diarize_model="));

    let eu = DeepgramConfig {
        region: DeepgramRegion::Eu,
        diarize: true,
        ..DeepgramConfig::default()
    }
    .build_listen_url()
    .unwrap();
    assert!(eu.starts_with("wss://api.eu.deepgram.com/v1/listen?"));
    assert!(eu.contains("diarize_model=latest"));
    assert!(!eu.contains("diarize=true"));

    let bad_rate = DeepgramConfig {
        recovery_rate: MAX_RECOVERY_RATE + 0.05,
        ..DeepgramConfig::default()
    };
    assert_eq!(
        bad_rate.build_listen_url(),
        Err(DeepgramError::InvalidConfig)
    );

    let bad_host = DeepgramConfig {
        endpoint_override: Some("wss://evil.example.com/v1/listen".into()),
        ..DeepgramConfig::default()
    };
    assert_eq!(
        bad_host.build_listen_url(),
        Err(DeepgramError::InvalidEndpoint)
    );

    // Regressão: bypass via userinfo (`@`) apontando para host externo deve ser rejeitado.
    for bypass in [
        "ws://127.0.0.1:80@evil.example/v1/listen",
        "ws://localhost:80@evil.example/v1/listen",
        "ws://127.0.0.1.evil.example:8080/v1/listen",
        "wss://127.0.0.1:8080/v1/listen",
        "ws://127.0.0.1/v1/listen",
    ] {
        let cfg = DeepgramConfig {
            endpoint_override: Some(bypass.into()),
            ..DeepgramConfig::default()
        };
        assert_eq!(
            cfg.build_listen_url(),
            Err(DeepgramError::InvalidEndpoint),
            "endpoint malicioso aceito: {bypass}"
        );
    }
}

#[test]
fn streaming_multicanal_parciais_finais_diarizacao_e_duracao_faturavel() {
    let secret = "dg_test_super_secret_key_999";
    let captured_auth = Arc::new(Mutex::new(String::new()));
    let captured_uri = Arc::new(Mutex::new(String::new()));

    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    let (addr, server_task) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let auth_clone = captured_auth.clone();
        let uri_clone = captured_uri.clone();

        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_hdr_async(
                stream,
                move |req: &Request, resp: Response| {
                    *uri_clone.lock().unwrap() = req.uri().to_string();
                    if let Some(v) = req.headers().get("authorization") {
                        *auth_clone.lock().unwrap() = v.to_str().unwrap_or("").to_owned();
                    }
                    Ok(resp)
                },
            )
            .await
            .unwrap();

            let mut binary_count = 0usize;
            while let Some(Ok(msg)) = ws.next().await {
                match msg {
                    Message::Binary(_) => {
                        binary_count += 1;
                        if binary_count == 1 {
                            // Envia parcial + final no canal 0 (microfone)
                            let partial = r#"{"type":"Results","channel_index":[0,2],"start":0.0,"duration":0.2,"is_final":false,"channel":{"alternatives":[{"transcript":"oi","words":[]}]}}"#;
                            ws.send(Message::Text(partial.into())).await.unwrap();
                            let final_ch0 = r#"{"type":"Results","channel_index":[0,2],"start":0.0,"duration":0.5,"is_final":true,"channel":{"alternatives":[{"transcript":"Oi pessoal","words":[{"word":"oi","punctuated_word":"Oi","start":0.05,"end":0.2},{"word":"pessoal","punctuated_word":"pessoal","start":0.22,"end":0.48}]}]}}"#;
                            ws.send(Message::Text(final_ch0.into())).await.unwrap();
                        } else if binary_count == 2 {
                            // Envia final no canal 1 (sistema) com diarização
                            let final_ch1 = r#"{"type":"Results","channel_index":[1,2],"start":0.5,"duration":0.5,"is_final":true,"channel":{"alternatives":[{"transcript":"Tudo bem","words":[{"word":"tudo","punctuated_word":"Tudo","start":0.55,"end":0.7,"speaker":0},{"word":"bem","punctuated_word":"bem","start":0.72,"end":0.95,"speaker":0}]}]}}"#;
                            ws.send(Message::Text(final_ch1.into())).await.unwrap();
                        }
                    }
                    Message::Text(t) if t.contains("CloseStream") => {
                        ws.send(Message::Text(r#"{"type":"Metadata","duration":1.0}"#.into()))
                            .await
                            .unwrap();
                        let _ = ws.close(None).await;
                        break;
                    }
                    _ => {}
                }
            }
        });
        (addr, task)
    });

    let dir = tempfile::tempdir().unwrap();
    let storage = Arc::new(Mutex::new(Storage::open_in_memory().unwrap()));
    let meeting = storage
        .lock()
        .unwrap()
        .create_meeting_with_provider(
            "Daily Deepgram",
            TranscriptionMode::Live,
            SttProvider::Deepgram,
        )
        .unwrap();

    let sink = MemoryLogSink::new();
    let logger = Logger::new(sink.clone());
    let observer = RecordingObserver::new();
    let (backend, sender_slot) = FakeAudioBackend::new();

    let dg_cfg = DeepgramConfig {
        endpoint_override: Some(format!("ws://{addr}/v1/listen")),
        diarize: true,
        backoff: Backoff {
            base_ms: 20,
            factor: 1.5,
            cap_ms: 100,
        },
        close_timeout_ms: 2_000,
        ..DeepgramConfig::default()
    };
    let session_cfg = SessionConfig {
        meeting_id: meeting.id.clone(),
        mode: TranscriptionMode::Live,
        temp_root: dir.path().to_path_buf(),
        window: WindowConfig::default(),
        gap_tolerance_100ns: 20_000,
    };

    let session = RecordingSession::start_deepgram(
        session_cfg,
        Box::new(backend),
        dg_cfg,
        ApiKey::parse(secret).unwrap(),
        storage.clone(),
        observer.clone(),
        logger,
    )
    .unwrap();

    // Envia 4 pacotes de 50 ms em ambos os canais (microfone + sistema).
    let sender = sender_slot.lock().unwrap().clone().unwrap();
    for i in 0..4u64 {
        let qpc = 10_000_000 + i * 500_000;
        let frames = FRAME_SAMPLES as u64;
        for src in [AudioSource::Microphone, AudioSource::System] {
            sender
                .send(RawCaptureMsg::Packet {
                    source: src,
                    packet: Packet {
                        qpc_100ns: qpc,
                        device_position: i * frames,
                        frames: frames as u32,
                        discontinuity: false,
                        timestamp_error: false,
                        silent: false,
                        reopen: None,
                    },
                    samples: vec![0.15; FRAME_SAMPLES],
                    channels: 1,
                    sample_rate: SAMPLE_RATE_16K,
                })
                .unwrap();
        }
        std::thread::sleep(Duration::from_millis(60));
    }

    let final_meeting = session.wait().unwrap();
    rt.block_on(server_task).unwrap();

    assert_eq!(final_meeting.status, MeetingStatus::Transcribed);
    assert_eq!(final_meeting.stt_provider, SttProvider::Deepgram);
    assert!(final_meeting.billable_duration_ms > 0);

    // Verifica handshake (auth + mip_opt_out + diarize_model=latest).
    assert_eq!(*captured_auth.lock().unwrap(), format!("Token {secret}"));
    let uri = captured_uri.lock().unwrap().clone();
    assert!(uri.contains("mip_opt_out=true"));
    assert!(uri.contains("diarize_model=latest"));
    assert!(!uri.contains("diarize=true"));

    // Parcial chegou no observer, mas não foi salvo no SQLite.
    assert!(!observer.partials.lock().unwrap().is_empty());

    let detail = storage
        .lock()
        .unwrap()
        .meeting_detail(&meeting.id)
        .unwrap()
        .unwrap();
    assert_eq!(detail.segments.len(), 2);
    assert_eq!(detail.segments[0].source, AudioSource::Microphone);
    assert_eq!(detail.segments[0].text, "Oi pessoal");
    assert_eq!(detail.segments[1].source, AudioSource::System);
    assert_eq!(detail.segments[1].text, "Tudo bem");
    assert_eq!(detail.segments[1].speaker_id.as_deref(), Some("Falante 1"));

    // INV-12: nem a chave nem o texto transcrito aparecem nos logs.
    let logs = sink.all_text();
    assert!(!logs.contains(secret));
    assert!(!logs.contains("Oi pessoal"));
    assert!(!logs.contains("Tudo bem"));
}

#[test]
fn reconexao_duas_quedas_sem_perder_nem_duplicar_finais_inv02() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(2)
        .enable_all()
        .build()
        .unwrap();

    let connections = Arc::new(AtomicUsize::new(0));
    let (addr, server_task) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let conns = connections.clone();

        let task = tokio::spawn(async move {
            for attempt in 0..3 {
                let (stream, _) = listener.accept().await.unwrap();
                conns.fetch_add(1, Ordering::SeqCst);
                let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
                let mut got_bin = 0usize;
                while let Some(Ok(msg)) = ws.next().await {
                    match msg {
                        Message::Binary(_) => {
                            got_bin += 1;
                            if attempt == 0 && got_bin == 1 {
                                let seg = r#"{"type":"Results","channel_index":[0,2],"start":0.0,"duration":0.2,"is_final":true,"channel":{"alternatives":[{"transcript":"um","words":[{"word":"um","start":0.02,"end":0.18}]}]}}"#;
                                ws.send(Message::Text(seg.into())).await.unwrap();
                                // Derruba conexão 1 abruptamente.
                                drop(ws);
                                break;
                            } else if attempt == 1 && got_bin == 1 {
                                // Envia palavra sobreposta já emitida ("um") + nova ("dois"), depois derruba conexão 2.
                                let seg = r#"{"type":"Results","channel_index":[0,2],"start":0.0,"duration":0.35,"is_final":true,"channel":{"alternatives":[{"transcript":"um dois","words":[{"word":"um","start":0.02,"end":0.18},{"word":"dois","start":0.22,"end":0.34}]}]}}"#;
                                ws.send(Message::Text(seg.into())).await.unwrap();
                                drop(ws);
                                break;
                            } else if attempt == 2 && got_bin == 1 {
                                // Conexão 3 envia sobreposição ("dois") + nova ("tres").
                                let seg = r#"{"type":"Results","channel_index":[0,2],"start":0.0,"duration":0.5,"is_final":true,"channel":{"alternatives":[{"transcript":"dois tres","words":[{"word":"dois","start":0.02,"end":0.15},{"word":"tres","start":0.36,"end":0.48}]}]}}"#;
                                ws.send(Message::Text(seg.into())).await.unwrap();
                            }
                        }
                        Message::Text(t) if t.contains("CloseStream") => {
                            ws.send(Message::Text(r#"{"type":"Metadata"}"#.into()))
                                .await
                                .unwrap();
                            let _ = ws.close(None).await;
                            break;
                        }
                        _ => {}
                    }
                }
            }
        });
        (addr, task)
    });

    struct CollectCb {
        finals: Vec<TranscriptSegment>,
        reconnecting: Vec<bool>,
    }
    impl pauta_desktop::stt::deepgram::DeepgramCallbacks for CollectCb {
        fn on_final(&mut self, seg: TranscriptSegment) -> Result<(), FailureStage> {
            self.finals.push(seg);
            Ok(())
        }
        fn on_partial(&mut self, _seg: TranscriptSegment) {}
        fn on_gap(&mut self, _gap: CaptureGap) -> Result<(), FailureStage> {
            Ok(())
        }
        fn on_reconnecting(&mut self, r: bool) {
            self.reconnecting.push(r);
        }
    }

    let (tx, rx) = std::sync::mpsc::channel();
    let producer = std::thread::spawn(move || {
        for i in 0..8u64 {
            let start = i * FRAME_SAMPLES as u64;
            tx.send(StreamAudioChunk {
                source: AudioSource::Microphone,
                start_sample: start,
                samples: vec![0.1; FRAME_SAMPLES],
            })
            .unwrap();
            tx.send(StreamAudioChunk {
                source: AudioSource::System,
                start_sample: start,
                samples: vec![0.0; FRAME_SAMPLES],
            })
            .unwrap();
            std::thread::sleep(Duration::from_millis(55));
        }
    });

    let cfg = DeepgramConfig {
        endpoint_override: Some(format!("ws://{addr}/v1/listen")),
        backoff: Backoff {
            base_ms: 15,
            factor: 1.5,
            cap_ms: 50,
        },
        close_timeout_ms: 1_500,
        ..DeepgramConfig::default()
    };
    let sink = MemoryLogSink::new();
    let logger = Logger::new(sink);
    let mut cb = CollectCb {
        finals: Vec::new(),
        reconnecting: Vec::new(),
    };

    let outcome = run_deepgram_stream(
        &cfg,
        &ApiKey::parse("dg_reconnect_key").unwrap(),
        rx,
        &mut cb,
        &logger,
    );
    producer.join().unwrap();
    rt.block_on(server_task).unwrap();

    assert_eq!(outcome.failure, None);
    assert_eq!(outcome.reconnects, 2);
    assert_eq!(connections.load(Ordering::SeqCst), 3);

    // Verifica INV-02: timestamps monotônicos e sem duplicar "um" nem "dois".
    let texts: Vec<&str> = cb.finals.iter().map(|s| s.text.as_str()).collect();
    assert_eq!(texts, vec!["um", "dois", "tres"]);
    for pair in cb.finals.windows(2) {
        assert!(pair[0].end_ms <= pair[1].start_ms);
    }
}

#[test]
fn erro_permanente_401_falha_sem_retry_infinito() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();

    let attempts = Arc::new(AtomicUsize::new(0));
    let (addr, server_task) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();
        let att = attempts.clone();

        let task = tokio::spawn(async move {
            let (mut stream, _) = listener.accept().await.unwrap();
            att.fetch_add(1, Ordering::SeqCst);
            let mut buf = [0u8; 1024];
            let _ = stream.read(&mut buf).await;
            let _ = stream
                .write_all(b"HTTP/1.1 401 Unauthorized\r\nContent-Length: 0\r\n\r\n")
                .await;
        });
        (addr, task)
    });

    struct NoopCb;
    impl pauta_desktop::stt::deepgram::DeepgramCallbacks for NoopCb {
        fn on_final(&mut self, _seg: TranscriptSegment) -> Result<(), FailureStage> {
            Ok(())
        }
        fn on_partial(&mut self, _seg: TranscriptSegment) {}
        fn on_gap(&mut self, _gap: CaptureGap) -> Result<(), FailureStage> {
            Ok(())
        }
        fn on_reconnecting(&mut self, _r: bool) {}
    }

    let (_tx, rx) = std::sync::mpsc::channel::<StreamAudioChunk>();
    let cfg = DeepgramConfig {
        endpoint_override: Some(format!("ws://{addr}/v1/listen")),
        max_reconnect_attempts: 5,
        ..DeepgramConfig::default()
    };
    let secret = "dg_invalid_secret_401";
    let sink = MemoryLogSink::new();
    let logger = Logger::new(sink.clone());

    let outcome = run_deepgram_stream(
        &cfg,
        &ApiKey::parse(secret).unwrap(),
        rx,
        &mut NoopCb,
        &logger,
    );
    rt.block_on(server_task).unwrap();

    assert_eq!(outcome.failure, Some(FailureStage::Transcription));
    assert_eq!(attempts.load(Ordering::SeqCst), 1);
    assert!(!sink.all_text().contains(secret));
}

#[test]
fn estouro_de_buffer_emite_lacuna_network_drop_inv03() {
    // Limite de 2 quadros (100 ms = 1600 amostras/canal).
    let mut buf = ReconnectBuffer::new(2, (FRAME_SAMPLES * 2) as u64);
    let f0 = PcmFrame {
        start_sample: 0,
        samples: vec![0i16; FRAME_SAMPLES * 2],
    };
    let f1 = PcmFrame {
        start_sample: FRAME_SAMPLES as u64,
        samples: vec![0i16; FRAME_SAMPLES * 2],
    };
    let f2 = PcmFrame {
        start_sample: (FRAME_SAMPLES * 2) as u64,
        samples: vec![0i16; FRAME_SAMPLES * 2],
    };

    assert_eq!(buf.push(f0), None);
    assert_eq!(buf.push(f1), None);
    let drop_range = buf
        .push(f2)
        .expect("deve emitir network_drop ao estourar limite");
    assert_eq!(drop_range.start_ms, 0);
    assert_eq!(drop_range.duration_ms, 50);

    // Persiste como CaptureGapKind::NetworkDrop no SQLite.
    let mut storage = Storage::open_in_memory().unwrap();
    let m = storage
        .create_meeting_with_provider("Queda rede", TranscriptionMode::Live, SttProvider::Deepgram)
        .unwrap();
    let gap = CaptureGap {
        id: "gap-overflow-1".into(),
        kind: CaptureGapKind::NetworkDrop,
        source: AudioSource::System,
        start_ms: drop_range.start_ms,
        duration_ms: drop_range.duration_ms,
        reason: "reconnect_buffer_overflow".into(),
    };
    storage.save_gap(&m.id, &gap).unwrap();
    let detail = storage.meeting_detail(&m.id).unwrap().unwrap();
    assert_eq!(detail.gaps.len(), 1);
    assert_eq!(detail.gaps[0].kind, CaptureGapKind::NetworkDrop);
}

#[test]
fn canal_silencioso_nao_trava_confirmacao_nem_gera_network_drop_falso() {
    // Apenas o canal 0 recebe finais; o canal 1 permanece calado.
    let mut assembler = TranscriptAssembler::new(2, false);
    let mut buf = ReconnectBuffer::new(2, (FRAME_SAMPLES * 3) as u64);

    for i in 0..10u64 {
        let frame = PcmFrame {
            start_sample: i * FRAME_SAMPLES as u64,
            samples: vec![0i16; FRAME_SAMPLES * 2],
        };
        let dropped = buf.push(frame);
        assert_eq!(
            dropped, None,
            "canal calado não deve causar estouro/network_drop falso no quadro {i}"
        );
        let _ = buf.next_to_send();
        let start_s = (i * 50) as f64 / 1000.0;
        let json = format!(
            r#"{{"type":"Results","channel_index":[0,2],"start":{start_s},"duration":0.05,"is_final":true,"channel":{{"alternatives":[{{"transcript":"ok","words":[{{"word":"ok","start":{start_s},"end":{end_s}}}]}}]}}}}"#,
            end_s = start_s + 0.05
        );
        let _ = assembler.ingest_json(&json, 0);
        buf.confirm_ms(assembler.confirmed_frontier_ms());
    }
    assert!(assembler.confirmed_frontier_ms() >= 450);
}

#[test]
fn eof_apos_close_stream_sem_metadata_falha_transcricao() {
    let rt = tokio::runtime::Builder::new_multi_thread()
        .worker_threads(1)
        .enable_all()
        .build()
        .unwrap();

    let (addr, server_task) = rt.block_on(async {
        let listener = TcpListener::bind("127.0.0.1:0").await.unwrap();
        let addr = listener.local_addr().unwrap();

        let task = tokio::spawn(async move {
            let (stream, _) = listener.accept().await.unwrap();
            let mut ws = tokio_tungstenite::accept_async(stream).await.unwrap();
            while let Some(Ok(msg)) = ws.next().await {
                if let Message::Text(t) = msg
                    && t.contains("CloseStream")
                {
                    // Fecha abruptamente sem enviar `Metadata`.
                    drop(ws);
                    break;
                }
            }
        });
        (addr, task)
    });

    struct NoopCb;
    impl pauta_desktop::stt::deepgram::DeepgramCallbacks for NoopCb {
        fn on_final(&mut self, _seg: TranscriptSegment) -> Result<(), FailureStage> {
            Ok(())
        }
        fn on_partial(&mut self, _seg: TranscriptSegment) {}
        fn on_gap(&mut self, _gap: CaptureGap) -> Result<(), FailureStage> {
            Ok(())
        }
        fn on_reconnecting(&mut self, _r: bool) {}
    }

    let (tx, rx) = std::sync::mpsc::channel::<StreamAudioChunk>();
    tx.send(StreamAudioChunk {
        source: AudioSource::Microphone,
        start_sample: 0,
        samples: vec![0.1; FRAME_SAMPLES],
    })
    .unwrap();
    drop(tx);

    let cfg = DeepgramConfig {
        endpoint_override: Some(format!("ws://{addr}/v1/listen")),
        close_timeout_ms: 500,
        ..DeepgramConfig::default()
    };
    let sink = MemoryLogSink::new();
    let logger = Logger::new(sink);

    let outcome = run_deepgram_stream(
        &cfg,
        &ApiKey::parse("dg_close_test_key").unwrap(),
        rx,
        &mut NoopCb,
        &logger,
    );
    rt.block_on(server_task).unwrap();

    assert_eq!(outcome.failure, Some(FailureStage::Transcription));
}

proptest! {
    /// Propriedade de segurança: qualquer `endpoint_override` com `@` ou host não loopback
    /// é sempre rejeitado.
    #[test]
    fn endpoint_override_rejeita_hosts_externos_e_userinfo(
        host in "[a-z]{3,12}\\.[a-z]{2,6}",
        port in 1u16..65535,
    ) {
        let urls = [
            format!("ws://127.0.0.1:{port}@{host}/v1/listen"),
            format!("ws://localhost:{port}@{host}/v1/listen"),
            format!("ws://{host}:{port}/v1/listen"),
            format!("wss://{host}:{port}/v1/listen"),
        ];
        for url in urls {
            let cfg = DeepgramConfig {
                endpoint_override: Some(url),
                ..DeepgramConfig::default()
            };
            prop_assert_eq!(cfg.build_listen_url(), Err(DeepgramError::InvalidEndpoint));
        }
    }

    /// Propriedade INV-03: se apenas um canal recebe finais, `confirmed_frontier_ms`
    /// acompanha esse canal sem ficar preso em zero.
    #[test]
    fn canal_ativo_unico_avanca_fronteira_de_confirmacao(
        active_ch in 0usize..2,
        end_ms in 50u64..10_000,
    ) {
        let mut assembler = TranscriptAssembler::new(2, false);
        let dur_s = end_ms as f64 / 1000.0;
        let json = format!(
            r#"{{"type":"Results","channel_index":[{active_ch},2],"start":0.0,"duration":{dur_s},"is_final":true,"channel":{{"alternatives":[{{"transcript":"ok","words":[]}}]}}}}"#
        );
        let _ = assembler.ingest_json(&json, 0);
        prop_assert!(assembler.confirmed_frontier_ms() >= end_ms.saturating_sub(1));
    }
    /// INV-02: para qualquer sequência de resultados finais e offsets de reconexão,
    /// os segmentos emitidos em cada canal são sempre monotônicos e sem sobreposição.
    #[test]
    fn inv02_montador_finais_sempre_monotonicos_entre_reconexoes(
        events in prop::collection::vec((0usize..2, 0u64..10_000, 0u64..5_000, 10u64..1_000), 1..40)
    ) {
        let mut assembler = TranscriptAssembler::new(2, false);
        let mut last_end: [u64; 2] = [0, 0];

        for (ch, offset_ms, start_rel_ms, dur_ms) in events {
            let start_s = start_rel_ms as f64 / 1000.0;
            let dur_s = dur_ms as f64 / 1000.0;
            let end_s = start_s + dur_s;
            let json = format!(
                r#"{{"type":"Results","channel_index":[{ch},2],"start":{start_s},"duration":{dur_s},"is_final":true,"channel":{{"alternatives":[{{"transcript":"palavra","words":[{{"word":"palavra","start":{start_s},"end":{end_s}}}]}}]}}}}"#
            );
            if let Some(AssemblerEvent::Final(seg)) = assembler.ingest_json(&json, offset_ms) {
                prop_assert!(seg.start_ms <= seg.end_ms);
                prop_assert!(seg.start_ms >= last_end[ch]);
                last_end[ch] = seg.end_ms;
            }
        }
    }
}
