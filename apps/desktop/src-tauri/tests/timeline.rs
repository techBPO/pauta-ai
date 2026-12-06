//! INV-02 (timestamps monotônicos, `start ≤ end`) e INV-03 (nenhuma lacuna passa em
//! silêncio) na captura do produto: detector de lacunas portado do S1 e o
//! processador de stream que normaliza para 16 kHz mono na linha do tempo da reunião.
//!
//! O gerador monta uma linha do tempo "verdadeira" a partir de tamanhos de pacote e
//! lacunas injetadas; o valor esperado vem do gerador, não do detector.

use pauta_desktop::capture::timeline::{
    GapDetector, MeetingClock, Packet, ReopenCause, StreamProcessor,
};
use pauta_desktop::capture::{AudioSource, CaptureGapKind};
use proptest::prelude::*;

const TOL_100NS: u64 = 20_000; // 2 ms
const TAXA: u32 = 48_000;

fn pacote(qpc: u64, quadros: u32) -> Packet {
    Packet {
        qpc_100ns: qpc,
        frames: quadros,
        ..Default::default()
    }
}

// ---------- detector (exemplos conhecidos, portados do S1) ----------

#[test]
fn pacotes_contiguos_nao_geram_lacuna() {
    let mut d = GapDetector::new(48_000, TOL_100NS);
    let a = d.process(&pacote(5_000_000, 480));
    let b = d.process(&pacote(5_100_000, 480));
    assert!(a.gap.is_none() && b.gap.is_none());
    assert_eq!(b.output_start_frame, 480);
}

#[test]
fn atraso_de_150ms_sem_flag_vira_queda_de_stream_com_7200_zeros() {
    let mut d = GapDetector::new(48_000, TOL_100NS);
    d.process(&pacote(0, 480));
    let b = d.process(&pacote(1_600_000, 480));
    let g = b.gap.expect("deveria registrar lacuna");
    assert_eq!(g.kind, CaptureGapKind::StreamDrop);
    assert_eq!(g.duration_100ns, 1_500_000);
    assert_eq!(g.zero_frames, 7_200);
    assert_eq!(b.output_start_frame, 7_680);
}

#[test]
fn flag_de_descontinuidade_vira_discontinuity() {
    let mut d = GapDetector::new(48_000, TOL_100NS);
    d.process(&pacote(0, 480));
    let mut p = pacote(400_000, 480);
    p.discontinuity = true;
    let g = d.process(&p).gap.unwrap();
    assert_eq!(g.kind, CaptureGapKind::Discontinuity);
    assert_eq!(g.zero_frames, 1_440);
}

#[test]
fn timestamp_que_volta_vira_timestamp_error_sem_zeros() {
    let mut d = GapDetector::new(48_000, TOL_100NS);
    d.process(&pacote(1_000_000, 480));
    let g = d.process(&pacote(1_050_000, 480)).gap.unwrap();
    assert_eq!(g.kind, CaptureGapKind::TimestampError);
    assert_eq!(g.zero_frames, 0);
}

#[test]
fn reabertura_vira_device_change_ou_stream_drop_conforme_a_causa() {
    let mut d = GapDetector::new(48_000, TOL_100NS);
    d.process(&pacote(0, 480));
    let mut p = pacote(2_100_000, 480);
    p.reopen = Some(ReopenCause::DeviceChange);
    assert_eq!(
        d.process(&p).gap.unwrap().kind,
        CaptureGapKind::DeviceChange
    );
    let mut p = Packet {
        timestamp_error: true,
        qpc_100ns: 3,
        ..pacote(0, 480)
    };
    p.reopen = Some(ReopenCause::StreamError);
    let g = d.process(&p).gap.unwrap();
    assert_eq!(g.kind, CaptureGapKind::StreamDrop);
    assert_eq!(g.zero_frames, 0);
}

#[test]
fn erro_de_timestamp_com_descontinuidade_usa_a_posicao_do_dispositivo() {
    let mut d = GapDetector::new(48_000, TOL_100NS);
    d.process(&Packet {
        qpc_100ns: 0,
        device_position: 0,
        frames: 480,
        ..Default::default()
    });
    let p = Packet {
        qpc_100ns: u64::MAX - 5,
        device_position: 7_680,
        frames: 480,
        timestamp_error: true,
        discontinuity: true,
        ..Default::default()
    };
    let dec = d.process(&p);
    let g = dec.gap.expect("a flag precisa virar lacuna (INV-03)");
    assert_eq!(g.kind, CaptureGapKind::Discontinuity);
    assert_eq!(g.zero_frames, 7_200);
    assert_eq!(dec.output_start_frame, 7_680);
}

// ---------- relógio da reunião ----------

#[test]
fn relogio_desconta_as_pausas() {
    let mut c = MeetingClock::default();
    c.start(10_000_000);
    assert_eq!(c.meeting_100ns(15_000_000), Some(5_000_000));
    c.pause(20_000_000);
    assert_eq!(c.meeting_100ns(25_000_000), None);
    assert_eq!(c.elapsed_ms(25_000_000), 1_000);
    c.resume(40_000_000);
    assert_eq!(c.meeting_100ns(40_000_000), Some(10_000_000));
    assert_eq!(c.elapsed_ms(45_000_000), 1_500);
    assert_eq!(c.period(), 2);
}

// ---------- processador de stream ----------

fn seno(quadros: usize, canais: usize) -> Vec<f32> {
    (0..quadros * canais)
        .map(|i| {
            0.5 * (2.0 * std::f32::consts::PI * 440.0 * (i / canais) as f32 / TAXA as f32).sin()
        })
        .collect()
}

#[test]
fn um_segundo_estereo_a_48k_vira_16000_amostras_mono_alinhadas_ao_inicio() {
    let mut c = MeetingClock::default();
    c.start(1_000_000);
    let mut p = StreamProcessor::new(AudioSource::Microphone, TAXA, TOL_100NS).unwrap();
    let mut total = 0usize;
    let mut proximo = 0u64;
    for i in 0..100u64 {
        let ch = p
            .process(&pacote(1_000_000 + i * 100_000, 480), &seno(480, 2), 2, &c)
            .unwrap();
        assert_eq!(ch.start_sample, proximo);
        assert!(ch.gaps.is_empty());
        proximo += ch.samples.len() as u64;
        total += ch.samples.len();
    }
    assert_eq!(total, 16_000);
}

#[test]
fn stream_que_comeca_depois_do_inicio_da_reuniao_e_alinhado_pelo_qpc_sem_lacuna() {
    // O loopback só entrega o primeiro pacote 500 ms depois do início: isso é silêncio
    // do sistema, não perda; o áudio entra na posição certa (500 ms = 8000 amostras).
    let mut c = MeetingClock::default();
    c.start(0);
    let mut p = StreamProcessor::new(AudioSource::System, TAXA, TOL_100NS).unwrap();
    let ch = p
        .process(&pacote(5_000_000, 480), &seno(480, 1), 1, &c)
        .unwrap();
    assert!(ch.gaps.is_empty());
    assert_eq!(ch.start_sample, 0);
    assert_eq!(ch.samples.len(), 8_000 + 160);
    assert!(ch.samples[..8_000].iter().all(|x| *x == 0.0));
}

#[test]
fn lacuna_vira_capture_gap_com_inicio_e_duracao_na_linha_do_tempo_da_reuniao() {
    let mut c = MeetingClock::default();
    c.start(0);
    let mut p = StreamProcessor::new(AudioSource::System, TAXA, TOL_100NS).unwrap();
    p.process(&pacote(0, 48_000), &seno(48_000, 1), 1, &c)
        .unwrap(); // 1 s
    let mut pk = pacote(10_000_000 + 1_500_000, 480); // 150 ms atrasado
    pk.discontinuity = true;
    let ch = p.process(&pk, &seno(480, 1), 1, &c).unwrap();
    assert_eq!(ch.gaps.len(), 1);
    let g = &ch.gaps[0];
    assert_eq!(g.kind, CaptureGapKind::Discontinuity);
    assert_eq!(g.source, AudioSource::System);
    assert_eq!(g.start_ms, 1_000);
    assert_eq!(g.duration_ms, 150);
    assert_eq!(ch.start_sample, 16_000);
    assert_eq!(ch.samples.len(), 2_400 + 160);
}

#[test]
fn pausa_e_retomada_nao_geram_lacuna_falsa_e_descartam_o_audio_da_pausa() {
    let mut c = MeetingClock::default();
    c.start(0);
    let mut p = StreamProcessor::new(AudioSource::Microphone, TAXA, TOL_100NS).unwrap();
    p.process(&pacote(0, 48_000), &seno(48_000, 1), 1, &c)
        .unwrap();
    c.pause(10_000_000);
    assert!(
        p.process(&pacote(10_000_000, 480), &seno(480, 1), 1, &c)
            .is_none()
    );
    c.resume(50_000_000);
    let ch = p
        .process(&pacote(50_000_000, 480), &seno(480, 1), 1, &c)
        .unwrap();
    assert!(ch.gaps.is_empty(), "pausa não é lacuna: {:?}", ch.gaps);
    assert_eq!(ch.start_sample, 16_000);
    assert_eq!(ch.samples.len(), 160);
}

#[test]
fn stream_perdido_e_nunca_reaberto_vira_lacuna_no_encerramento() {
    let mut c = MeetingClock::default();
    c.start(0);
    let mut p = StreamProcessor::new(AudioSource::System, TAXA, TOL_100NS).unwrap();
    p.process(&pacote(0, 48_000), &seno(48_000, 1), 1, &c)
        .unwrap();
    p.notify_stream_lost(ReopenCause::StreamError);
    let gaps = p.finish();
    assert_eq!(gaps.len(), 1);
    assert_eq!(gaps[0].kind, CaptureGapKind::StreamDrop);
    assert_eq!(gaps[0].start_ms, 1_000);
}

#[test]
fn nivel_do_sinal_e_medido_por_pacote() {
    let mut c = MeetingClock::default();
    c.start(0);
    let mut p = StreamProcessor::new(AudioSource::Microphone, TAXA, TOL_100NS).unwrap();
    let mut silencio = pacote(0, 480);
    silencio.silent = true;
    let ch = p.process(&silencio, &vec![0.3; 480], 1, &c).unwrap();
    assert_eq!(ch.level.rms_dbfs, -100.0);
    assert!(
        ch.samples.iter().all(|x| *x == 0.0),
        "pacote SILENT vira zeros"
    );
    let ch = p
        .process(&pacote(100_000, 480), &vec![0.5; 480], 1, &c)
        .unwrap();
    // RMS de um sinal constante 0,5 = 0,5 → −6,02 dBFS.
    assert!(
        (ch.level.rms_dbfs - (-6.0206)).abs() < 0.01,
        "{:?}",
        ch.level
    );
}

// ---------- propriedades ----------

fn taxa() -> impl Strategy<Value = u32> {
    prop_oneof![Just(16_000u32), Just(44_100), Just(48_000), Just(96_000)]
}

fn lacuna() -> impl Strategy<Value = u64> {
    prop_oneof![4 => Just(0u64), 1 => (TOL_100NS + 100)..100_000_000u64]
}

fn lacuna_quadros() -> impl Strategy<Value = u64> {
    prop_oneof![3 => Just(0u64), 1 => 200u64..480_000]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// INV-02 + INV-03 no detector: toda lacuna injetada vira registro, sem lacuna
    /// falsa, e a saída é estritamente crescente.
    #[test]
    fn inv03_detector_registra_toda_lacuna_injetada(
        taxa in taxa(),
        pacotes in prop::collection::vec((1u32..4000, lacuna()), 1..200),
        inicio in 0u64..1_000_000_000_000,
    ) {
        let mut d = GapDetector::new(taxa, TOL_100NS);
        let mut t: u128 = inicio as u128 * taxa as u128;
        let mut ultimo: Option<u64> = None;
        let (mut injetadas, mut registradas) = (0usize, 0usize);
        for (i, (quadros, gap)) in pacotes.iter().enumerate() {
            if i > 0 && *gap > 0 {
                t += *gap as u128 * taxa as u128;
                injetadas += 1;
            }
            let dec = d.process(&pacote((t / taxa as u128) as u64, *quadros));
            if let Some(a) = ultimo {
                prop_assert!(dec.output_start_frame > a);
            }
            ultimo = Some(dec.output_start_frame);
            if let Some(g) = dec.gap {
                registradas += 1;
                prop_assert!(i > 0 && *gap > 0, "lacuna falsa no pacote {}", i);
                let esperado = (*gap as f64 * taxa as f64 / 1e7).round() as i64;
                prop_assert!((g.zero_frames as i64 - esperado).abs() <= 1);
            }
            t += *quadros as u128 * 10_000_000u128;
        }
        prop_assert_eq!(registradas, injetadas);
    }

    /// INV-03 com TIMESTAMP_ERROR e DATA_DISCONTINUITY combinados: toda lacuna e toda
    /// flag de descontinuidade viram registro; nenhum pacote contíguo vira lacuna falsa.
    #[test]
    fn inv03_flags_combinadas_nunca_escondem_lacuna(
        taxa in taxa(),
        pacotes in prop::collection::vec(
            (1u32..4000, lacuna_quadros(), prop::bool::weighted(0.5),
             prop::bool::weighted(0.3), prop::bool::weighted(0.1), any::<u64>()),
            1..200,
        ),
        inicio in 0u64..1_000_000_000_000,
    ) {
        let mut d = GapDetector::new(taxa, TOL_100NS);
        let mut t: u128 = inicio as u128 * taxa as u128;
        let mut posicao = 0u64;
        let (mut esperadas, mut registradas) = (0usize, 0usize);
        let mut ultimo: Option<u64> = None;
        for (i, (quadros, gap, gap_com_flag, erro_ts, disc_extra, lixo)) in pacotes.iter().enumerate() {
            let gap = if i == 0 { 0 } else { *gap };
            t += gap as u128 * 10_000_000u128;
            posicao += gap;
            let descontinuidade = (gap > 0 && *gap_com_flag) || *disc_extra;
            let dec = d.process(&Packet {
                qpc_100ns: if *erro_ts { *lixo } else { (t / taxa as u128) as u64 },
                device_position: posicao,
                frames: *quadros,
                discontinuity: descontinuidade,
                timestamp_error: *erro_ts,
                ..Default::default()
            });
            if let Some(a) = ultimo {
                prop_assert!(dec.output_start_frame > a);
            }
            ultimo = Some(dec.output_start_frame);
            let deve = i > 0 && (gap > 0 || descontinuidade);
            esperadas += deve as usize;
            match dec.gap {
                Some(g) => {
                    registradas += 1;
                    prop_assert!(deve, "lacuna falsa no pacote {}", i);
                    prop_assert!((g.zero_frames as i64 - gap as i64).abs() <= 1);
                }
                None => prop_assert!(!deve, "pacote {} escondeu lacuna", i),
            }
            t += *quadros as u128 * 10_000_000u128;
            posicao += *quadros as u64;
        }
        prop_assert_eq!(registradas, esperadas);
    }

    /// INV-02 + INV-03 no processador completo (detector + mono + 16 kHz + relógio com
    /// pausas): os blocos de saída são contíguos e crescentes, cada lacuna injetada
    /// (fora das pausas) vira exatamente um `CaptureGap` com `start_ms` crescente, e
    /// pausar/retomar nunca cria lacuna falsa.
    #[test]
    fn inv02_inv03_processador_contiguo_e_sem_lacuna_escondida(
        passos in prop::collection::vec((1u32..2400, lacuna(), prop::bool::weighted(0.05)), 1..150),
        canais in 1usize..3,
        inicio in 0u64..1_000_000_000,
    ) {
        let mut c = MeetingClock::default();
        c.start(inicio);
        let mut p = StreamProcessor::new(AudioSource::System, TAXA, TOL_100NS).unwrap();
        let mut t: u128 = inicio as u128 * TAXA as u128;
        let mut proximo: Option<u64> = None;
        let mut ultimo_gap_ms: Option<u64> = None;
        let (mut injetadas, mut registradas) = (0usize, 0usize);
        for (quadros, gap, pausa) in &passos {
            if *pausa {
                let agora = (t / TAXA as u128) as u64;
                c.pause(agora);
                t += 30_000_000u128 * TAXA as u128; // 3 s de pausa
                c.resume((t / TAXA as u128) as u64);
            } else if *gap > 0 && proximo.is_some() {
                t += *gap as u128 * TAXA as u128;
                injetadas += 1;
            }
            let qpc = (t / TAXA as u128) as u64;
            let ch = p.process(&pacote(qpc, *quadros), &vec![0.1; *quadros as usize * canais], canais, &c)
                .expect("relógio ativo");
            if let Some(n) = proximo {
                prop_assert_eq!(ch.start_sample, n, "bloco não contíguo");
            }
            proximo = Some(ch.start_sample + ch.samples.len() as u64);
            for g in &ch.gaps {
                registradas += 1;
                prop_assert!(g.start_ms * 16 <= ch.start_sample + ch.samples.len() as u64);
                if let Some(u) = ultimo_gap_ms {
                    prop_assert!(g.start_ms >= u, "start_ms de lacuna voltou");
                }
                ultimo_gap_ms = Some(g.start_ms);
            }
            t += *quadros as u128 * 10_000_000u128;
        }
        prop_assert_eq!(registradas, injetadas);
        prop_assert!(p.finish().is_empty());
    }
}
