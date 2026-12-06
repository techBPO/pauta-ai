//! INV-06: as transições de `Meeting.status` seguem só o grafo definido na Spec 002
//! (R3.2) e `failed` sempre guarda a etapa.
//!
//! O grafo esperado está escrito aqui como literal, copiado da spec e do contrato de
//! `@pauta/shared`, e não é recalculado a partir do código.

use pauta_desktop::state::{
    FailureStage, MeetingEvent, MeetingState, MeetingStatus, can_transition,
};
use proptest::prelude::*;

use MeetingStatus::*;

/// Arestas permitidas (Spec 002 + Spec 004): `draft → recording ⇄ paused → finalizing →
/// transcribed → processing → ready` (e `ready → processing`), mais `failed` a partir de
/// qualquer etapa ativa e a retentativa.
const ARESTAS: &[(MeetingStatus, MeetingStatus)] = &[
    (Draft, Recording),
    (Draft, Failed),
    (Recording, Paused),
    (Recording, Finalizing),
    (Recording, Failed),
    (Paused, Recording),
    (Paused, Finalizing),
    (Paused, Failed),
    (Finalizing, Transcribed),
    (Finalizing, Failed),
    (Transcribed, Processing),
    (Processing, Ready),
    (Processing, Failed),
    (Ready, Processing),
    (Failed, Recording),
    (Failed, Finalizing),
    (Failed, Processing),
];

fn permitida(de: MeetingStatus, para: MeetingStatus) -> bool {
    ARESTAS.contains(&(de, para))
}

const TODOS: [MeetingStatus; 8] = [
    Draft,
    Recording,
    Paused,
    Finalizing,
    Transcribed,
    Processing,
    Ready,
    Failed,
];

#[test]
fn can_transition_bate_com_o_grafo_da_spec_nos_64_pares() {
    for de in TODOS {
        for para in TODOS {
            assert_eq!(
                can_transition(de, para),
                permitida(de, para),
                "{de:?} -> {para:?}"
            );
        }
    }
}

#[test]
fn caminho_feliz_com_pausa() {
    let s = MeetingState::initial();
    assert_eq!(
        s,
        MeetingState {
            status: Draft,
            failed_stage: None
        }
    );
    let s = s.apply(MeetingEvent::Start).unwrap();
    let s = s.apply(MeetingEvent::Pause).unwrap();
    assert_eq!(s.status, Paused);
    let s = s.apply(MeetingEvent::Resume).unwrap();
    let s = s.apply(MeetingEvent::Finish).unwrap();
    assert_eq!(s.status, Finalizing);
    let s = s.apply(MeetingEvent::CompleteTranscription).unwrap();
    assert_eq!(
        s,
        MeetingState {
            status: Transcribed,
            failed_stage: None
        }
    );
}

#[test]
fn transcrita_e_terminal() {
    let s = MeetingState {
        status: Transcribed,
        failed_stage: None,
    };
    for ev in [
        MeetingEvent::Start,
        MeetingEvent::Pause,
        MeetingEvent::Resume,
        MeetingEvent::Finish,
        MeetingEvent::CompleteTranscription,
        MeetingEvent::Fail(FailureStage::Capture),
        MeetingEvent::Retry,
    ] {
        assert!(s.apply(ev).is_err(), "{ev:?} não pode sair de transcribed");
    }
}

#[test]
fn falha_guarda_a_etapa_e_a_retentativa_volta_para_a_etapa_certa() {
    let gravando = MeetingState {
        status: Recording,
        failed_stage: None,
    };
    let f = gravando
        .apply(MeetingEvent::Fail(FailureStage::Capture))
        .unwrap();
    assert_eq!(
        f,
        MeetingState {
            status: Failed,
            failed_stage: Some(FailureStage::Capture)
        }
    );
    assert_eq!(f.apply(MeetingEvent::Retry).unwrap().status, Recording);

    let finalizando = MeetingState {
        status: Finalizing,
        failed_stage: None,
    };
    let f = finalizando
        .apply(MeetingEvent::Fail(FailureStage::Transcription))
        .unwrap();
    assert_eq!(f.failed_stage, Some(FailureStage::Transcription));
    assert_eq!(f.apply(MeetingEvent::Retry).unwrap().status, Recording);

    let f = finalizando
        .apply(MeetingEvent::Fail(FailureStage::Finalization))
        .unwrap();
    assert_eq!(f.apply(MeetingEvent::Retry).unwrap().status, Finalizing);
    let f = finalizando
        .apply(MeetingEvent::Fail(FailureStage::Persistence))
        .unwrap();
    assert_eq!(f.apply(MeetingEvent::Retry).unwrap().status, Finalizing);

    let processando = MeetingState {
        status: Processing,
        failed_stage: None,
    };
    let f = processando
        .apply(MeetingEvent::Fail(FailureStage::AiProcessing))
        .unwrap();
    assert_eq!(f.apply(MeetingEvent::Retry).unwrap().status, Processing);
}

#[test]
fn falha_sobre_falha_e_rejeitada() {
    let f = MeetingState {
        status: Failed,
        failed_stage: Some(FailureStage::Capture),
    };
    assert!(
        f.apply(MeetingEvent::Fail(FailureStage::Transcription))
            .is_err()
    );
}

#[test]
fn nomes_iguais_aos_do_contrato_typescript() {
    let nomes: Vec<&str> = TODOS.iter().map(|s| s.as_str()).collect();
    assert_eq!(
        nomes,
        [
            "draft",
            "recording",
            "paused",
            "finalizing",
            "transcribed",
            "processing",
            "ready",
            "failed"
        ]
    );
    for s in TODOS {
        assert_eq!(MeetingStatus::parse(s.as_str()), Some(s));
    }
    assert_eq!(MeetingStatus::parse("interrupted"), None);
    assert_eq!(FailureStage::Finalization.as_str(), "finalization");
    assert_eq!(FailureStage::AiProcessing.as_str(), "ai_processing");
    assert_eq!(
        FailureStage::parse("persistence"),
        Some(FailureStage::Persistence)
    );
    assert_eq!(
        FailureStage::parse("ai_processing"),
        Some(FailureStage::AiProcessing)
    );
}

fn etapa() -> impl Strategy<Value = FailureStage> {
    prop_oneof![
        Just(FailureStage::Capture),
        Just(FailureStage::Transcription),
        Just(FailureStage::Finalization),
        Just(FailureStage::Persistence),
        Just(FailureStage::AiProcessing),
    ]
}

fn evento() -> impl Strategy<Value = MeetingEvent> {
    prop_oneof![
        Just(MeetingEvent::Start),
        Just(MeetingEvent::Pause),
        Just(MeetingEvent::Resume),
        Just(MeetingEvent::Finish),
        Just(MeetingEvent::CompleteTranscription),
        Just(MeetingEvent::StartAiProcessing),
        Just(MeetingEvent::CompleteAiProcessing),
        etapa().prop_map(MeetingEvent::Fail),
        Just(MeetingEvent::Retry),
    ]
}

/// Destino esperado de cada evento, pela spec (literal, não pelo código).
fn destino_esperado(atual: MeetingState, ev: MeetingEvent) -> Option<MeetingStatus> {
    match (atual.status, ev) {
        (Draft, MeetingEvent::Start) => Some(Recording),
        (Recording, MeetingEvent::Pause) => Some(Paused),
        (Paused, MeetingEvent::Resume) => Some(Recording),
        (Recording | Paused, MeetingEvent::Finish) => Some(Finalizing),
        (Finalizing, MeetingEvent::CompleteTranscription) => Some(Transcribed),
        (Transcribed | Ready, MeetingEvent::StartAiProcessing) => Some(Processing),
        (Processing, MeetingEvent::CompleteAiProcessing) => Some(Ready),
        (Draft | Recording | Paused | Finalizing | Processing, MeetingEvent::Fail(_)) => {
            Some(Failed)
        }
        (Failed, MeetingEvent::Retry) => match atual.failed_stage? {
            FailureStage::Capture | FailureStage::Transcription => Some(Recording),
            FailureStage::Finalization | FailureStage::Persistence => Some(Finalizing),
            FailureStage::AiProcessing => Some(Processing),
        },
        _ => None,
    }
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(1024))]

    /// INV-06: qualquer sequência de eventos só percorre arestas do grafo; evento
    /// inválido é rejeitado sem mudar o estado; `failed` sempre guarda a etapa e só
    /// `failed` tem etapa.
    #[test]
    fn inv06_sequencias_arbitrarias_respeitam_o_grafo(eventos in prop::collection::vec(evento(), 0..64)) {
        let mut estado = MeetingState::initial();
        for ev in eventos {
            let esperado = destino_esperado(estado, ev);
            match estado.apply(ev) {
                Ok(prox) => {
                    prop_assert!(permitida(estado.status, prox.status),
                        "aresta fora do grafo: {:?} -> {:?} via {:?}", estado.status, prox.status, ev);
                    prop_assert_eq!(Some(prox.status), esperado);
                    prop_assert_eq!(prox.status == Failed, prox.failed_stage.is_some());
                    if let MeetingEvent::Fail(e) = ev {
                        prop_assert_eq!(prox.failed_stage, Some(e));
                    }
                    estado = prox;
                }
                Err(_) => prop_assert_eq!(esperado, None, "evento válido rejeitado: {:?} em {:?}", ev, estado),
            }
        }
    }
}
