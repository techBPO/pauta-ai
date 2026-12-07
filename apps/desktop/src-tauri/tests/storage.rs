//! Persistência local em SQLite (R3.1–R3.5): criar, salvar segmentos e lacunas,
//! fechar e reabrir o arquivo, recuperar sessão interrompida e excluir de vez.

use pauta_desktop::capture::{AudioSource, CaptureGap, CaptureGapKind};
use pauta_desktop::state::{FailureStage, MeetingEvent, MeetingStatus, TranscriptionMode};
use pauta_desktop::storage::{Storage, StorageError, iso8601_utc};
use pauta_desktop::stt::{SttProvider, TranscriptSegment};

fn segmento(
    id: &str,
    start_ms: u64,
    end_ms: u64,
    text: &str,
    source: AudioSource,
) -> TranscriptSegment {
    TranscriptSegment {
        id: id.into(),
        start_ms,
        end_ms,
        text: text.into(),
        source,
        is_final: true,
        speaker_id: None,
    }
}

fn lacuna(id: &str, start_ms: u64) -> CaptureGap {
    CaptureGap {
        id: id.into(),
        kind: CaptureGapKind::DeviceChange,
        source: AudioSource::System,
        start_ms,
        duration_ms: 230,
        reason: "device_reopened".into(),
    }
}

#[test]
fn datas_em_iso_8601_utc() {
    assert_eq!(iso8601_utc(0), "1970-01-01T00:00:00.000Z");
    assert_eq!(iso8601_utc(1_700_000_000_123), "2023-11-14T22:13:20.123Z");
    assert_eq!(iso8601_utc(951_782_400_000), "2000-02-29T00:00:00.000Z");
}

#[test]
fn reuniao_criada_comeca_em_draft_com_id_local() {
    let mut s = Storage::open_in_memory().unwrap();
    let m = s
        .create_meeting("Planejamento", TranscriptionMode::Live)
        .unwrap();
    assert_eq!(m.status, MeetingStatus::Draft);
    assert_eq!(m.failed_stage, None);
    assert_eq!(m.title, "Planejamento");
    assert_eq!(m.id.len(), 36, "UUIDv7 textual");
    assert_eq!(&m.id[14..15], "7", "versão 7");
}

#[test]
fn persistencia_sobrevive_a_fechar_e_reabrir_o_arquivo() {
    let dir = tempfile::tempdir().unwrap();
    let caminho = dir.path().join("pauta.sqlite3");
    let id = {
        let mut s = Storage::open(&caminho).unwrap();
        let m = s
            .create_meeting("Daily", TranscriptionMode::PostMeeting)
            .unwrap();
        s.apply_event(&m.id, MeetingEvent::Start).unwrap();
        s.save_segments(
            &m.id,
            &[
                segmento(
                    "s2",
                    4_000,
                    6_500,
                    "seguimos com o item dois",
                    AudioSource::System,
                ),
                segmento(
                    "s1",
                    1_000,
                    3_000,
                    "bom dia a todos",
                    AudioSource::Microphone,
                ),
            ],
        )
        .unwrap();
        s.save_gap(&m.id, &lacuna("g1", 3_500)).unwrap();
        s.set_duration(&m.id, 7_000).unwrap();
        s.apply_event(&m.id, MeetingEvent::Finish).unwrap();
        s.apply_event(&m.id, MeetingEvent::CompleteTranscription)
            .unwrap();
        m.id
    };
    let s = Storage::open(&caminho).unwrap();
    let d = s
        .meeting_detail(&id)
        .unwrap()
        .expect("reunião existe depois de reabrir");
    assert_eq!(d.meeting.status, MeetingStatus::Transcribed);
    assert_eq!(d.meeting.mode, TranscriptionMode::PostMeeting);
    assert_eq!(d.meeting.duration_ms, 7_000);
    assert!(d.meeting.ended_at_ms.is_some());
    assert_eq!(d.meeting.gap_count, 1);
    assert_eq!(d.meeting.segment_count, 2);
    assert_eq!(
        d.segments,
        vec![
            segmento(
                "s1",
                1_000,
                3_000,
                "bom dia a todos",
                AudioSource::Microphone
            ),
            segmento(
                "s2",
                4_000,
                6_500,
                "seguimos com o item dois",
                AudioSource::System
            ),
        ]
    );
    assert_eq!(d.gaps, vec![lacuna("g1", 3_500)]);
}

#[test]
fn migrations_sao_idempotentes() {
    let dir = tempfile::tempdir().unwrap();
    let caminho = dir.path().join("pauta.sqlite3");
    let v1 = Storage::open(&caminho).unwrap().schema_version().unwrap();
    let v2 = Storage::open(&caminho).unwrap().schema_version().unwrap();
    assert_eq!(v1, v2);
    assert!(v1 >= 1);
}

#[test]
fn salvar_o_mesmo_segmento_duas_vezes_nao_duplica() {
    let mut s = Storage::open_in_memory().unwrap();
    let m = s.create_meeting("x", TranscriptionMode::Live).unwrap();
    let seg = segmento("s1", 0, 10, "oi", AudioSource::Microphone);
    s.save_segments(&m.id, std::slice::from_ref(&seg)).unwrap();
    s.save_segments(&m.id, std::slice::from_ref(&seg)).unwrap();
    assert_eq!(s.meeting_detail(&m.id).unwrap().unwrap().segments.len(), 1);
}

#[test]
fn segmento_com_inicio_depois_do_fim_e_rejeitado() {
    let mut s = Storage::open_in_memory().unwrap();
    let m = s.create_meeting("x", TranscriptionMode::Live).unwrap();
    let r = s.save_segments(
        &m.id,
        &[segmento("s1", 500, 100, "x", AudioSource::Microphone)],
    );
    assert!(matches!(r, Err(StorageError::InvalidSegment)));
}

#[test]
fn transicao_invalida_nao_e_persistida() {
    let mut s = Storage::open_in_memory().unwrap();
    let m = s.create_meeting("x", TranscriptionMode::Live).unwrap();
    assert!(matches!(
        s.apply_event(&m.id, MeetingEvent::Pause),
        Err(StorageError::InvalidTransition(_))
    ));
    assert_eq!(
        s.meeting(&m.id).unwrap().unwrap().status,
        MeetingStatus::Draft
    );
}

#[test]
fn lista_da_mais_recente_para_a_mais_antiga() {
    let mut s = Storage::open_in_memory().unwrap();
    let a = s
        .create_meeting("primeira", TranscriptionMode::Live)
        .unwrap();
    let b = s
        .create_meeting("segunda", TranscriptionMode::Live)
        .unwrap();
    let c = s
        .create_meeting("terceira", TranscriptionMode::Live)
        .unwrap();
    let ids: Vec<String> = s
        .list_meetings()
        .unwrap()
        .into_iter()
        .map(|m| m.id)
        .collect();
    assert_eq!(ids, vec![c.id, b.id, a.id]);
}

#[test]
fn renomear_atualiza_o_titulo() {
    let mut s = Storage::open_in_memory().unwrap();
    let m = s.create_meeting("", TranscriptionMode::Live).unwrap();
    s.rename_meeting(&m.id, "Revisão do contrato").unwrap();
    assert_eq!(
        s.meeting(&m.id).unwrap().unwrap().title,
        "Revisão do contrato"
    );
    assert!(matches!(
        s.rename_meeting("nao-existe", "x"),
        Err(StorageError::NotFound)
    ));
}

#[test]
fn sessao_interrompida_vira_falha_recuperavel_sem_perder_segmentos() {
    let dir = tempfile::tempdir().unwrap();
    let caminho = dir.path().join("pauta.sqlite3");
    let (gravando, pausada, finalizando, pronta) = {
        let mut s = Storage::open(&caminho).unwrap();
        let g = s
            .create_meeting("gravando", TranscriptionMode::Live)
            .unwrap();
        s.apply_event(&g.id, MeetingEvent::Start).unwrap();
        s.save_segments(
            &g.id,
            &[segmento(
                "a",
                0,
                900,
                "texto salvo",
                AudioSource::Microphone,
            )],
        )
        .unwrap();
        let p = s
            .create_meeting("pausada", TranscriptionMode::Live)
            .unwrap();
        s.apply_event(&p.id, MeetingEvent::Start).unwrap();
        s.apply_event(&p.id, MeetingEvent::Pause).unwrap();
        let f = s
            .create_meeting("finalizando", TranscriptionMode::Live)
            .unwrap();
        s.apply_event(&f.id, MeetingEvent::Start).unwrap();
        s.apply_event(&f.id, MeetingEvent::Finish).unwrap();
        let t = s.create_meeting("pronta", TranscriptionMode::Live).unwrap();
        s.apply_event(&t.id, MeetingEvent::Start).unwrap();
        s.apply_event(&t.id, MeetingEvent::Finish).unwrap();
        s.apply_event(&t.id, MeetingEvent::CompleteTranscription)
            .unwrap();
        (g.id, p.id, f.id, t.id)
        // fecha sem encerrar: simula o app caindo no meio da gravação
    };
    let mut s = Storage::open(&caminho).unwrap();
    let mut recuperadas = s.recover_interrupted().unwrap();
    recuperadas.sort();
    let mut esperadas = vec![gravando.clone(), pausada.clone(), finalizando.clone()];
    esperadas.sort();
    assert_eq!(recuperadas, esperadas);

    let g = s.meeting_detail(&gravando).unwrap().unwrap();
    assert_eq!(g.meeting.status, MeetingStatus::Failed);
    assert_eq!(g.meeting.failed_stage, Some(FailureStage::Capture));
    assert!(g.meeting.interrupted);
    assert_eq!(g.segments.len(), 1, "segmentos já gravados ficam");
    let f = s.meeting(&finalizando).unwrap().unwrap();
    assert_eq!(f.failed_stage, Some(FailureStage::Finalization));
    let t = s.meeting(&pronta).unwrap().unwrap();
    assert_eq!(t.status, MeetingStatus::Transcribed);
    assert!(!t.interrupted);
    // Rodar de novo não muda nada.
    assert!(s.recover_interrupted().unwrap().is_empty());
}

#[test]
fn excluir_remove_reuniao_segmentos_e_lacunas_de_vez_inclusive_do_arquivo() {
    let dir = tempfile::tempdir().unwrap();
    let caminho = dir.path().join("pauta.sqlite3");
    let marcador = "marcador-confidencial-7f3a9c";
    let (apagar, manter) = {
        let mut s = Storage::open(&caminho).unwrap();
        let a = s.create_meeting("apagar", TranscriptionMode::Live).unwrap();
        s.save_segments(
            &a.id,
            &[segmento("a1", 0, 1_000, marcador, AudioSource::Microphone)],
        )
        .unwrap();
        s.save_gap(&a.id, &lacuna("ga", 10)).unwrap();
        let b = s.create_meeting("manter", TranscriptionMode::Live).unwrap();
        s.save_segments(
            &b.id,
            &[segmento("b1", 0, 1_000, "fica", AudioSource::System)],
        )
        .unwrap();
        assert!(s.delete_meeting(&a.id).unwrap());
        assert!(
            !s.delete_meeting(&a.id).unwrap(),
            "segunda exclusão não acha nada"
        );
        (a.id, b.id)
    };
    let s = Storage::open(&caminho).unwrap();
    assert!(s.meeting_detail(&apagar).unwrap().is_none());
    assert_eq!(s.count_rows_for_meeting(&apagar).unwrap(), (0, 0, 0));
    assert_eq!(
        s.meeting_detail(&manter).unwrap().unwrap().segments.len(),
        1
    );
    drop(s);
    // Nada do texto apagado sobra nas páginas livres do arquivo (secure_delete).
    for entrada in std::fs::read_dir(dir.path()).unwrap() {
        let bytes = std::fs::read(entrada.unwrap().path()).unwrap();
        assert!(
            !bytes
                .windows(marcador.len())
                .any(|w| w == marcador.as_bytes()),
            "o texto apagado continua no arquivo"
        );
    }
}

#[test]
fn configuracoes_do_app() {
    let mut s = Storage::open_in_memory().unwrap();
    assert_eq!(s.get_setting("consent_accepted").unwrap(), None);
    s.set_setting("consent_accepted", "true").unwrap();
    s.set_setting("consent_accepted", "false").unwrap();
    assert_eq!(
        s.get_setting("consent_accepted").unwrap().as_deref(),
        Some("false")
    );
}

#[test]
fn migration_v2_persiste_provedor_duracao_faturavel_speaker_e_network_drop() {
    let mut s = Storage::open_in_memory().unwrap();
    assert_eq!(s.schema_version().unwrap(), 4);

    let local = s.create_meeting("Local", TranscriptionMode::Live).unwrap();
    assert_eq!(local.stt_provider, SttProvider::LocalWhisper);
    assert_eq!(local.billable_duration_ms, 0);

    let dg = s
        .create_meeting_with_provider("Nuvem", TranscriptionMode::Live, SttProvider::Deepgram)
        .unwrap();
    assert_eq!(dg.stt_provider, SttProvider::Deepgram);
    s.set_billable_duration(&dg.id, 120_500).unwrap();

    let mut seg = segmento("seg-dg-1", 100, 900, "Olá time", AudioSource::System);
    seg.speaker_id = Some("Falante 1".into());
    s.save_segments(&dg.id, &[seg]).unwrap();

    let gap = CaptureGap {
        id: "gap-net-1".into(),
        kind: CaptureGapKind::NetworkDrop,
        source: AudioSource::System,
        start_ms: 2_000,
        duration_ms: 1_500,
        reason: "reconnect_buffer_overflow".into(),
    };
    s.save_gap(&dg.id, &gap).unwrap();

    let detail = s.meeting_detail(&dg.id).unwrap().unwrap();
    assert_eq!(detail.meeting.stt_provider, SttProvider::Deepgram);
    assert_eq!(detail.meeting.billable_duration_ms, 120_500);
    assert_eq!(detail.segments.len(), 1);
    assert_eq!(detail.segments[0].speaker_id.as_deref(), Some("Falante 1"));
    assert_eq!(detail.gaps.len(), 1);
    assert_eq!(detail.gaps[0].kind, CaptureGapKind::NetworkDrop);
}

#[test]
fn migracao_de_banco_v1_preserva_dados_e_integridade_fk() {
    let dir = tempfile::tempdir().unwrap();
    let db_path = dir.path().join("legacy-v1.sqlite3");

    // Cria banco manualmente no schema v1 (exatamente como no marco 002) com dados reais.
    {
        let conn = rusqlite::Connection::open(&db_path).unwrap();
        conn.execute_batch(
            r#"
            PRAGMA foreign_keys = ON;
            CREATE TABLE meetings (
                id            TEXT PRIMARY KEY NOT NULL,
                title         TEXT NOT NULL DEFAULT '',
                status        TEXT NOT NULL CHECK (status IN ('draft','recording','paused','finalizing','transcribed','failed')),
                failed_stage  TEXT CHECK (failed_stage IN ('capture','transcription','finalization','persistence')),
                mode          TEXT NOT NULL CHECK (mode IN ('live','post-meeting')),
                started_at_ms INTEGER NOT NULL,
                ended_at_ms   INTEGER,
                duration_ms   INTEGER NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
                interrupted   INTEGER NOT NULL DEFAULT 0,
                updated_at_ms INTEGER NOT NULL,
                CHECK ((status = 'failed') = (failed_stage IS NOT NULL))
            );
            CREATE TABLE transcript_segments (
                id         TEXT PRIMARY KEY NOT NULL,
                meeting_id TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
                source     TEXT NOT NULL CHECK (source IN ('microphone','system')),
                start_ms   INTEGER NOT NULL CHECK (start_ms >= 0),
                end_ms     INTEGER NOT NULL,
                text       TEXT NOT NULL,
                CHECK (start_ms <= end_ms)
            );
            CREATE TABLE capture_gaps (
                id          TEXT PRIMARY KEY NOT NULL,
                meeting_id  TEXT NOT NULL REFERENCES meetings (id) ON DELETE CASCADE,
                kind        TEXT NOT NULL CHECK (kind IN ('discontinuity','timestamp_error','device_change','stream_drop')),
                source      TEXT NOT NULL CHECK (source IN ('microphone','system')),
                start_ms    INTEGER NOT NULL CHECK (start_ms >= 0),
                duration_ms INTEGER NOT NULL CHECK (duration_ms >= 0),
                reason      TEXT NOT NULL
            );
            CREATE TABLE app_settings (
                key   TEXT PRIMARY KEY NOT NULL,
                value TEXT NOT NULL
            );
            INSERT INTO meetings (id, title, status, mode, started_at_ms, duration_ms, updated_at_ms)
                VALUES ('m-v1', 'Legado 002', 'transcribed', 'live', 1000, 5000, 6000);
            INSERT INTO transcript_segments (id, meeting_id, source, start_ms, end_ms, text)
                VALUES ('s-v1', 'm-v1', 'microphone', 100, 900, 'Texto legado');
            INSERT INTO capture_gaps (id, meeting_id, kind, source, start_ms, duration_ms, reason)
                VALUES ('g-v1', 'm-v1', 'stream_drop', 'system', 1000, 200, 'drop');
            PRAGMA user_version = 1;
            "#,
        )
        .unwrap();
    }

    // Abre com Storage (dispara migration v1 -> v2 -> v3 -> v4).
    let mut s = Storage::open(&db_path).unwrap();
    assert_eq!(s.schema_version().unwrap(), 4);

    let detail = s.meeting_detail("m-v1").unwrap().unwrap();
    assert_eq!(detail.meeting.title, "Legado 002");
    assert_eq!(detail.meeting.stt_provider, SttProvider::LocalWhisper);
    assert_eq!(detail.meeting.billable_duration_ms, 0);
    assert_eq!(detail.segments.len(), 1);
    assert_eq!(detail.segments[0].text, "Texto legado");
    assert_eq!(detail.segments[0].speaker_id, None);
    assert_eq!(detail.gaps.len(), 1);
    assert_eq!(detail.gaps[0].kind, CaptureGapKind::StreamDrop);

    // Agora aceita gravar lacuna `network_drop` na reunião migrada.
    s.save_gap(
        "m-v1",
        &CaptureGap {
            id: "g-v2".into(),
            kind: CaptureGapKind::NetworkDrop,
            source: AudioSource::System,
            start_ms: 2000,
            duration_ms: 500,
            reason: "reconnect_buffer_overflow".into(),
        },
    )
    .unwrap();
    drop(s);

    // Verifica integridade referencial no SQLite.
    let conn = rusqlite::Connection::open(&db_path).unwrap();
    let mut stmt = conn.prepare("PRAGMA foreign_key_check").unwrap();
    let violations: Vec<String> = stmt
        .query_map([], |r| r.get::<_, String>(0))
        .unwrap()
        .map(|r| r.unwrap())
        .collect();
    assert!(violations.is_empty(), "violações de FK: {violations:?}");
}

#[test]
fn migration_v3_persiste_notas_templates_resumos_revisao_e_exclui_em_cascata() {
    use pauta_desktop::ai::{
        ActionItemStatus, MeetingSummaryOutput, RawActionItemOutput, RawDecisionOutput,
    };

    let mut s = Storage::open_in_memory().unwrap();
    assert_eq!(s.schema_version().unwrap(), 4);

    // Templates padrão são semeados na v3
    let tpls = s.list_summary_templates().unwrap();
    assert!(tpls.len() >= 3);
    let custom = s
        .save_custom_template(None, "Sprint Review", "Destaque bloqueios de entrega")
        .unwrap();
    assert_eq!(custom.name, "Sprint Review");

    let m = s
        .create_meeting("Reunião IA", TranscriptionMode::Live)
        .unwrap();
    s.apply_event(&m.id, MeetingEvent::Start).unwrap();
    s.apply_event(&m.id, MeetingEvent::Finish).unwrap();
    s.apply_event(&m.id, MeetingEvent::CompleteTranscription)
        .unwrap();
    s.apply_event(&m.id, MeetingEvent::StartAiProcessing)
        .unwrap();

    s.save_meeting_notes(&m.id, "Lembrar de validar erro 429")
        .unwrap();

    let output = MeetingSummaryOutput {
        summary: "Resumo validado.".into(),
        decisions: vec![RawDecisionOutput {
            text: "Manter local-first".into(),
            segment_ids: vec!["seg-1".into()],
        }],
        action_items: vec![RawActionItemOutput {
            title: "Criar teste de cota".into(),
            assignee: None,
            due_date: None,
            segment_ids: vec!["seg-1".into()],
            status: "pending_review".into(),
        }],
        open_questions: vec!["Quando sai o piloto?".into()],
        topics: vec!["Codex".into()],
    };
    let version = s.save_summary_version(&m.id, &custom.id, &output).unwrap();
    let ready = s
        .apply_event(&m.id, MeetingEvent::CompleteAiProcessing)
        .unwrap();
    assert_eq!(ready.status, MeetingStatus::Ready);

    // Revisão de tarefa e decisão
    s.update_action_item(
        &version.action_items[0].id,
        "Criar teste de cota 429",
        Some("Bruno"),
        Some("2026-12-15"),
        ActionItemStatus::Confirmed,
    )
    .unwrap();
    s.update_decision_status(&version.decisions[0].id, ActionItemStatus::Confirmed)
        .unwrap();

    let detail = s.meeting_detail(&m.id).unwrap().unwrap();
    assert_eq!(detail.notes, "Lembrar de validar erro 429");
    let latest = detail.latest_summary.expect("resumo salvo");
    assert_eq!(latest.decisions[0].status, ActionItemStatus::Confirmed);
    assert_eq!(latest.action_items[0].status, ActionItemStatus::Confirmed);
    assert_eq!(latest.action_items[0].assignee.as_deref(), Some("Bruno"));
    assert_eq!(
        latest.action_items[0].due_date.as_deref(),
        Some("2026-12-15")
    );

    // Exclusão permanente remove notas e resumos em cascata (INV-11)
    assert!(s.delete_meeting(&m.id).unwrap());
    assert!(s.latest_summary_version(&m.id).unwrap().is_none());
    assert_eq!(s.get_meeting_notes(&m.id).unwrap(), "");
}

#[test]
fn recover_interrupted_recupera_reuniao_travada_em_processing() {
    let mut s = Storage::open_in_memory().unwrap();
    let m = s
        .create_meeting("Resumo interrompido", TranscriptionMode::Live)
        .unwrap();
    s.apply_event(&m.id, MeetingEvent::Start).unwrap();
    s.apply_event(&m.id, MeetingEvent::Finish).unwrap();
    s.apply_event(&m.id, MeetingEvent::CompleteTranscription)
        .unwrap();
    s.save_segments(
        &m.id,
        &[segmento(
            "seg-p1",
            0,
            1000,
            "Texto preservado",
            AudioSource::Microphone,
        )],
    )
    .unwrap();
    s.apply_event(&m.id, MeetingEvent::StartAiProcessing)
        .unwrap();

    let recovered = s.recover_interrupted().unwrap();
    assert_eq!(recovered, vec![m.id.clone()]);

    let after = s.meeting(&m.id).unwrap().unwrap();
    assert_eq!(after.status, MeetingStatus::Failed);
    assert_eq!(after.failed_stage, Some(FailureStage::AiProcessing));
    assert!(after.interrupted);

    // Pode tentar novamente voltando para `processing` sem perder segmentos.
    let retried = s.apply_event(&m.id, MeetingEvent::Retry).unwrap();
    assert_eq!(retried.status, MeetingStatus::Processing);
    assert_eq!(s.meeting_detail(&m.id).unwrap().unwrap().segments.len(), 1);
}
