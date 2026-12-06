//! INV-01 (segmentos finais não se sobrepõem nem se duplicam, deduplicação por
//! palavra) e INV-02 (`start ≤ end`, monotônicos) na transcrição do produto.
//!
//! Os exemplos e os property tests da deduplicação foram portados do spike S2
//! (`spikes/002-whisper-ptbr/tests/dedup.rs`); no fim estão as propriedades do
//! agrupamento em frases e do transcritor incremental com VAD.

mod common;

use common::{Fala, MotorFalso, PALAVRAS, audio};
use pauta_desktop::capture::AudioSource;
use pauta_desktop::stt::dedup::{Deduplicator, Window, plan_windows};
use pauta_desktop::stt::live::{LiveTranscriber, WindowConfig, group_words};
use pauta_desktop::stt::{Segment, TranscriptSegment};
use proptest::prelude::*;

fn seg(start_ms: i64, end_ms: i64, text: &str) -> Segment {
    Segment {
        start_ms,
        end_ms,
        text: text.into(),
    }
}

fn janela(start_ms: i64, end_ms: i64) -> Window {
    Window { start_ms, end_ms }
}

fn textos(d: &Deduplicator) -> Vec<&str> {
    d.finals().iter().map(|s| s.text.as_str()).collect()
}

// ---------- exemplos conhecidos ----------

#[test]
fn fala_vista_nas_duas_janelas_entra_uma_vez() {
    // Janelas [0,10000) e [8000,18000), sobreposição 2000, corte da primeira em 9000.
    // "b" (8200..8800) aparece nas duas, com tempos um pouco diferentes.
    let mut d = Deduplicator::new(2_000, 300);
    d.add_window(
        janela(0, 10_000),
        &[
            seg(0, 4_000, "a"),
            seg(8_200, 8_800, "b"),
            seg(9_300, 10_000, "c cortado"),
        ],
        false,
    );
    d.add_window(
        janela(8_000, 18_000),
        &[
            seg(8_250, 8_850, "b"),
            seg(9_300, 11_000, "c inteiro"),
            seg(12_000, 15_000, "d"),
        ],
        true,
    );
    assert_eq!(textos(&d), vec!["a", "b", "c inteiro", "d"]);
}

#[test]
fn fragmento_no_inicio_da_janela_seguinte_e_descartado() {
    let mut d = Deduplicator::new(2_000, 300);
    d.add_window(
        janela(0, 10_000),
        &[seg(7_000, 8_500, "fala completa")],
        false,
    );
    // A janela seguinte começa em 8000 e vê só o fim da fala, como fragmento.
    d.add_window(
        janela(8_000, 18_000),
        &[seg(8_000, 8_500, "pleta"), seg(9_000, 12_000, "nova")],
        true,
    );
    assert_eq!(textos(&d), vec!["fala completa", "nova"]);
}

#[test]
fn sobreposicao_de_tempo_e_cortada_no_fim_do_anterior() {
    let mut d = Deduplicator::new(2_000, 0);
    d.add_window(janela(0, 10_000), &[seg(1_000, 5_000, "x")], false);
    d.add_window(janela(8_000, 18_000), &[seg(8_000, 9_500, "y")], true);
    // "y" começa depois do fim de "x": nada muda. Agora um caso com sobreposição real:
    let mut d2 = Deduplicator::new(2_000, 0);
    d2.add_window(janela(0, 10_000), &[seg(1_000, 8_900, "x")], false);
    d2.add_window(janela(8_000, 18_000), &[seg(8_600, 12_000, "y")], true);
    assert_eq!(d.finals()[1], seg(8_000, 9_500, "y"));
    assert_eq!(
        d2.finals(),
        &[seg(1_000, 8_900, "x"), seg(8_900, 12_000, "y")]
    );
}

#[test]
fn palavras_repetidas_na_emenda_sao_removidas() {
    // O fim do segmento anterior se repete no começo do próximo, e o próximo começa antes
    // de o anterior terminar (8400 < 8900 − tolerância): é a mesma fala ouvida duas vezes.
    let mut d = Deduplicator::new(2_000, 0).with_tolerance(300);
    d.add_window(
        janela(0, 10_000),
        &[seg(0, 8_900, "vamos abrir a vaga ainda este mês.")],
        false,
    );
    d.add_window(
        janela(8_000, 18_000),
        &[seg(8_400, 12_000, "ainda este mês, com início previsto")],
        true,
    );
    assert_eq!(
        textos(&d),
        vec!["vamos abrir a vaga ainda este mês.", "com início previsto"]
    );
}

#[test]
fn uma_palavra_repetida_nao_e_removida() {
    // "sim" "sim" pode ser fala legítima; só emendas com 2+ palavras são removidas.
    let mut d = Deduplicator::new(2_000, 0);
    d.add_window(janela(0, 10_000), &[seg(0, 3_000, "sim")], false);
    d.add_window(janela(8_000, 18_000), &[seg(9_000, 10_000, "sim")], true);
    assert_eq!(textos(&d), vec!["sim", "sim"]);
}

#[test]
fn palavra_repetida_rapido_na_mesma_janela_nao_some() {
    // Regressão achada pelo property test do transcritor: "pode, pode" com inícios a
    // 160 ms (menos que a tolerância) na mesma janela era descartado como a mesma fala.
    let mut d = Deduplicator::new(2_000, 300).with_tolerance(300);
    d.add_window(
        janela(0, 10_000),
        &[seg(340, 460, "pode"), seg(500, 620, "pode")],
        true,
    );
    assert_eq!(textos(&d), vec!["pode", "pode"]);
}

#[test]
fn repeticao_legitima_logo_depois_de_fala_reencontrada_na_janela_seguinte_fica() {
    // A janela seguinte reencontra o "pode" final (coberto) e ouve um segundo "pode"
    // 160 ms depois: só o primeiro é a mesma fala.
    let mut d = Deduplicator::new(2_000, 0).with_tolerance(300);
    d.add_window(janela(0, 10_000), &[seg(8_340, 8_460, "pode")], false);
    d.add_window(
        janela(8_000, 18_000),
        &[seg(8_340, 8_460, "pode"), seg(8_500, 8_620, "pode")],
        true,
    );
    assert_eq!(textos(&d), vec!["pode", "pode"]);
}

#[test]
fn frase_identica_em_momentos_distintos_nao_some() {
    // Duas falas legítimas com o mesmo texto, 1,6 s uma da outra (menos que a
    // sobreposição): os tempos não batem, então não é a mesma fala.
    let mut d = Deduplicator::new(2_000, 0).with_tolerance(300);
    d.add_window(
        janela(0, 10_000),
        &[
            seg(1_000, 2_000, "pode repetir"),
            seg(2_600, 3_600, "pode repetir"),
        ],
        false,
    );
    d.add_window(
        janela(8_000, 18_000),
        &[seg(9_000, 10_000, "pode repetir")],
        true,
    );
    assert_eq!(
        textos(&d),
        vec!["pode repetir", "pode repetir", "pode repetir"]
    );
}

#[test]
fn prefixo_repetido_em_fala_seguinte_nao_e_removido() {
    // A fala seguinte começa com as mesmas palavras, mas depois de a anterior terminar.
    let mut d = Deduplicator::new(2_000, 0).with_tolerance(300);
    d.add_window(
        janela(0, 10_000),
        &[
            seg(0, 2_000, "vamos votar agora"),
            seg(2_500, 5_000, "vamos votar agora mesmo"),
        ],
        true,
    );
    assert_eq!(
        textos(&d),
        vec!["vamos votar agora", "vamos votar agora mesmo"]
    );
}

#[test]
fn mesma_fala_com_inicio_compativel_entra_uma_vez() {
    // Mesmo texto e inícios a 200 ms (dentro da tolerância): é a mesma fala. A janela
    // seguinte começa em 16000, então ali a fala aparece a partir de 16000.
    let mut d = Deduplicator::new(4_000, 0).with_tolerance(300);
    d.add_window(
        janela(0, 20_000),
        &[seg(15_800, 20_000, "fala cortada no fim")],
        false,
    );
    d.add_window(
        janela(16_000, 36_000),
        &[seg(16_000, 18_000, "fala cortada no fim")],
        true,
    );
    assert_eq!(textos(&d), vec!["fala cortada no fim"]);
}

#[test]
fn segmento_cortado_no_fim_da_janela_nao_engole_o_seguinte() {
    // Caso real (whisper small, janela de 20 s): o último segmento da janela é esticado
    // até a borda (7000..20000) e o texto sai cortado. Ele não pode virar final, senão o
    // segmento seguinte (16000..21260, ponto médio antes de 20000) é descartado e a fala some.
    // (Esse era o comportamento antes da correção.)
    let mut d = Deduplicator::new(4_000, 0);
    d.add_window(
        janela(0, 20_000),
        &[
            seg(0, 7_000, "bom dia a todos"),
            seg(7_000, 20_000, "a pauta tem quatro itens o"),
        ],
        false,
    );
    d.add_window(
        janela(16_000, 36_000),
        &[
            seg(
                16_000,
                21_260,
                "a migração do servidor e os próximos passos",
            ),
            seg(21_260, 24_220, "começando pelo primeiro item"),
        ],
        true,
    );
    // O segmento cortado começa antes da janela seguinte (16000), então ela não o vê
    // inteiro: ele vira final, mas só reivindica o tempo até 16000, e a continuação entra.
    assert_eq!(
        textos(&d),
        vec![
            "bom dia a todos",
            "a pauta tem quatro itens o",
            "a migração do servidor e os próximos passos",
            "começando pelo primeiro item"
        ]
    );
    assert_eq!(d.finals()[1].end_ms, 16_000);
}

#[test]
fn segmento_cortado_que_cabe_na_janela_seguinte_e_adiado() {
    // Começa depois de 16000 (início da próxima janela): a próxima janela o vê inteiro.
    let mut d = Deduplicator::new(4_000, 0);
    d.add_window(
        janela(0, 20_000),
        &[seg(0, 10_000, "a"), seg(16_500, 20_000, "b cort")],
        false,
    );
    d.add_window(
        janela(16_000, 36_000),
        &[seg(16_500, 21_000, "b completo")],
        true,
    );
    assert_eq!(textos(&d), vec!["a", "b completo"]);
}

// ---------- propriedades ----------

/// Verifica INV-01 (parte de tempo) e INV-02 nos segmentos finais.
fn assert_sem_sobreposicao(finais: &[Segment]) -> Result<(), TestCaseError> {
    for s in finais {
        prop_assert!(s.start_ms <= s.end_ms, "início depois do fim: {s:?}");
    }
    for par in finais.windows(2) {
        prop_assert!(
            par[0].end_ms <= par[1].start_ms,
            "sobreposição: {:?} e {:?}",
            par[0],
            par[1]
        );
    }
    Ok(())
}

fn segmento_arbitrario() -> impl Strategy<Value = Segment> {
    (-5_000i64..120_000, -5_000i64..120_000, "[a-c ]{0,6}").prop_map(|(a, b, texto)| Segment {
        start_ms: a,
        end_ms: b,
        text: texto,
    })
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, ..ProptestConfig::default() })]

    /// Para qualquer entrada, mesmo incoerente (fim antes do início, fora da janela,
    /// fora de ordem), os segmentos finais nunca se sobrepõem.
    #[test]
    fn inv01_finais_nunca_se_sobrepoem(
        janelas in prop::collection::vec(
            ((0i64..100_000), (1_000i64..30_000), prop::collection::vec(segmento_arbitrario(), 0..8)),
            1..8,
        ),
        sobreposicao in 0i64..6_000,
        guarda in 0i64..1_000,
    ) {
        let mut d = Deduplicator::new(sobreposicao, guarda);
        let n = janelas.len();
        for (i, (inicio, duracao, segs)) in janelas.into_iter().enumerate() {
            d.add_window(janela(inicio, inicio + duracao), &segs, i + 1 == n);
        }
        assert_sem_sobreposicao(d.finals())?;
    }

    /// Modelo do Whisper: falas reais sem sobreposição; cada janela devolve as falas
    /// inteiras dentro dela com tempos tremidos em até `tremor` ms e fragmentos das
    /// falas cortadas pelas bordas. Se cada fala dura mais que 4·tremor e no máximo
    /// sobreposição − 8·tremor, toda fala aparece exatamente uma vez, inteira, em ordem.
    #[test]
    fn inv01_cada_fala_aparece_exatamente_uma_vez(
        janela_ms in 10_000i64..30_000,
        sobreposicao in 2_000i64..5_000,
        tremor in 0i64..150,
        falas in prop::collection::vec((0i64..3_000, 0.0f64..1.0, 0usize..4), 1..40),
        sementes in prop::collection::vec(-1.0f64..1.0, 0..4_000),
    ) {
        simular_e_conferir(janela_ms, sobreposicao, tremor, &falas, &sementes, false)?;
    }

    /// Mesmo modelo, com o defeito observado no whisper small real: quando a fala é
    /// cortada pela borda direita, o Whisper omite o texto cortado e estica o último
    /// segmento da janela até o fim dela. Ainda assim os finais não se sobrepõem e
    /// toda fala aparece inteira exatamente uma vez (antes da correção, a fala cortada
    /// sumia na janela seguinte). Limitação conhecida da granularidade por segmento:
    /// como o fim real do segmento esticado é desconhecido, o pedaço dele que a janela
    /// seguinte ouve pode sobrar como fragmento extra (texto parcial repetido, sem
    /// sobreposição de tempo). Por isso o harness recomenda granularidade por palavra.
    #[test]
    fn inv01_ultimo_segmento_esticado_nao_engole_a_fala_seguinte(
        janela_ms in 10_000i64..30_000,
        sobreposicao in 2_000i64..5_000,
        tremor in 0i64..150,
        falas in prop::collection::vec((0i64..3_000, 0.0f64..1.0, 0usize..4), 1..40),
        sementes in prop::collection::vec(-1.0f64..1.0, 0..4_000),
    ) {
        simular_e_conferir(janela_ms, sobreposicao, tremor, &falas, &sementes, true)?;
    }
}

/// Rótulos das falas sintéticas. Repetem-se de propósito, e uns são prefixo de outros,
/// para exercitar a deduplicação por texto: frase igual em momentos distintos não é
/// duplicata.
const FRASES: [&str; 4] = [
    "sim",
    "pode repetir",
    "pode repetir por favor",
    "vamos votar agora",
];

/// Simula as janelas sobre falas sintéticas e confere que cada fala sai exatamente uma vez.
/// `esticar`: nas janelas não finais, omite o fragmento cortado à direita e estica o último
/// segmento até o fim da janela.
fn simular_e_conferir(
    janela_ms: i64,
    sobreposicao: i64,
    tremor: i64,
    falas: &[(i64, f64, usize)],
    sementes: &[f64],
    esticar: bool,
) -> Result<(), TestCaseError> {
    // Falas no tempo real.
    let d_min = 4 * tremor + 1;
    let d_max = sobreposicao - 8 * tremor;
    let mut reais = Vec::new();
    let mut t = 0i64;
    for (pausa, frac, rotulo) in falas {
        let dur = d_min + ((d_max - d_min) as f64 * frac) as i64;
        t += pausa;
        reais.push((t, t + dur, FRASES[*rotulo].to_string()));
        t += dur;
    }
    let total = t + 1;
    let plano = plan_windows(total, janela_ms, sobreposicao);
    let mut k = 0usize;
    let mut tremer = |v: i64| {
        let s = sementes.get(k).copied().unwrap_or(0.0);
        k += 1;
        v + (s * tremor as f64) as i64
    };

    let guarda = 2 * tremor;
    // O mesmo trecho visto em duas janelas difere em até 2·tremor; duas falas distintas
    // começam a pelo menos 4·tremor + 1 uma da outra.
    let mut d = Deduplicator::new(sobreposicao, guarda).with_tolerance(2 * tremor);
    for (idx, jn) in plano.iter().enumerate() {
        let ultima = idx + 1 == plano.len();
        let mut segs = Vec::new();
        for (a, b, nome) in &reais {
            let dentro = *a >= jn.start_ms && *b <= jn.end_ms;
            let corta = *a < jn.end_ms && *b > jn.start_ms && !dentro;
            if dentro {
                let ia = tremer(*a).clamp(jn.start_ms, jn.end_ms);
                let ib = tremer(*b).clamp(ia, jn.end_ms);
                segs.push(seg(ia, ib, nome));
            } else if corta {
                let cortada_a_direita = *b > jn.end_ms;
                if esticar && cortada_a_direita && !ultima {
                    continue;
                }
                // Fragmento: a parte visível da fala, com texto marcado e diferente das
                // palavras inteiras.
                let ia = tremer((*a).max(jn.start_ms)).clamp(jn.start_ms, jn.end_ms);
                let ib = tremer((*b).min(jn.end_ms)).clamp(ia, jn.end_ms);
                segs.push(seg(ia, ib, &format!("~{}", nome.replace(' ', "_"))));
            }
        }
        if esticar
            && !ultima
            && let Some(ultimo) = segs.iter_mut().filter(|s| !s.text.starts_with('~')).last()
        {
            ultimo.end_ms = jn.end_ms;
        }
        d.add_window(*jn, &segs, ultima);
    }

    assert_sem_sobreposicao(d.finals())?;
    let esperado: Vec<&str> = reais.iter().map(|(_, _, n)| n.as_str()).collect();
    let inteiras: Vec<&str> = d
        .finals()
        .iter()
        .map(|s| s.text.as_str())
        .filter(|t| !t.starts_with('~'))
        .collect();
    prop_assert_eq!(&inteiras, &esperado);
    if !esticar {
        // Sem o defeito de esticar, nenhum fragmento sobra.
        prop_assert_eq!(d.finals().len(), esperado.len());
    }
    Ok(())
}

// ---------- agrupamento em frases ----------

#[test]
fn palavras_viram_frases_nas_pausas_e_na_pontuacao_final() {
    let palavras = [
        seg(0, 300, "bom"),
        seg(320, 600, "dia."),
        seg(650, 900, "vamos"),
        seg(950, 1_200, "começar"),
        seg(2_500, 2_800, "primeiro"),
        seg(2_820, 3_000, "item"),
    ];
    let frases = group_words(&palavras, 800);
    assert_eq!(
        frases,
        vec![
            seg(0, 600, "bom dia."),
            seg(650, 1_200, "vamos começar"),
            seg(2_500, 3_000, "primeiro item")
        ]
    );
}

fn palavra_arbitraria() -> impl Strategy<Value = (i64, i64, String)> {
    (0i64..2_000, 0i64..1_500, "[a-c]{1,4}[.?!,]?")
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    /// O agrupamento preserva todas as palavras, em ordem, e mantém INV-01/INV-02:
    /// frases em ordem, `start ≤ end` e sem sobreposição.
    #[test]
    fn inv01_agrupar_preserva_palavras_e_nao_sobrepoe(
        entradas in prop::collection::vec(palavra_arbitraria(), 0..80),
        pausa in 100i64..2_000,
    ) {
        let mut t = 0i64;
        let palavras: Vec<Segment> = entradas.iter().map(|(gap, dur, txt)| {
            t += gap;
            let s = seg(t, t + dur, txt);
            t += dur;
            s
        }).collect();
        let frases = group_words(&palavras, pausa);
        assert_sem_sobreposicao(&frases)?;
        let de_volta: Vec<String> = frases.iter().flat_map(|f| f.text.split(' ').map(String::from).collect::<Vec<_>>()).collect();
        let originais: Vec<String> = palavras.iter().map(|p| p.text.clone()).collect();
        prop_assert_eq!(de_volta, originais);
    }
}

// ---------- transcritor incremental (janelas + VAD + deduplicação + frases) ----------

/// Roda o transcritor sobre o áudio sintético, em blocos de `bloco` amostras, e
/// devolve os segmentos finais emitidos.
fn transcrever(
    falas: &[Fala],
    total_ms: u64,
    cfg: WindowConfig,
    bloco: usize,
) -> (Vec<TranscriptSegment>, usize) {
    let a = audio(falas, total_ms);
    let mut motor = MotorFalso::default();
    let mut t = LiveTranscriber::new(AudioSource::Microphone, cfg);
    let mut saida = Vec::new();
    let mut pos = 0usize;
    while pos < a.len() {
        let fim = (pos + bloco).min(a.len());
        t.push(pos as u64, &a[pos..fim]);
        saida.extend(t.poll(&mut motor).expect("motor falso não falha"));
        pos = fim;
    }
    saida.extend(t.finish(&mut motor).expect("motor falso não falha"));
    (saida, motor.chamadas)
}

fn palavras_inteiras(segs: &[TranscriptSegment]) -> Vec<String> {
    segs.iter()
        .flat_map(|s| s.text.split(' ').map(String::from).collect::<Vec<_>>())
        .filter(|p| !p.starts_with('~'))
        .collect()
}

#[test]
fn silencio_total_nao_chama_o_motor_nem_gera_segmentos() {
    let (segs, chamadas) = transcrever(&[], 70_000, WindowConfig::default(), 1_600);
    assert!(segs.is_empty());
    assert_eq!(chamadas, 0, "o VAD deve pular janelas sem fala");
}

#[test]
fn falas_curtas_saem_inteiras_uma_vez_com_fonte_e_ids_unicos() {
    let falas = vec![
        Fala {
            k: 0,
            inicio_ms: 1_000,
            fim_ms: 1_400,
        },
        Fala {
            k: 0,
            inicio_ms: 1_600,
            fim_ms: 2_000,
        },
        Fala {
            k: 3,
            inicio_ms: 29_800,
            fim_ms: 30_400,
        },
        Fala {
            k: 4,
            inicio_ms: 45_000,
            fim_ms: 45_500,
        },
    ];
    let (segs, _) = transcrever(&falas, 60_000, WindowConfig::default(), 4_800);
    assert_eq!(
        palavras_inteiras(&segs),
        vec!["sim", "sim", "vamos", "votar"]
    );
    let mut ids: Vec<&str> = segs.iter().map(|s| s.id.as_str()).collect();
    ids.sort();
    ids.dedup();
    assert_eq!(ids.len(), segs.len());
    assert!(
        segs.iter()
            .all(|s| s.source == AudioSource::Microphone && s.is_final)
    );
}

#[test]
fn vad_corta_a_janela_no_silencio_antes_do_maximo() {
    // Fala contínua até 12 s e depois silêncio: com janela mínima de 10 s, a primeira
    // janela fecha no silêncio (≈12,3 s) e as palavras saem antes de 30 s de áudio.
    let falas: Vec<Fala> = (0..20)
        .map(|i| Fala {
            k: i % PALAVRAS.len(),
            inicio_ms: 500 + i as u64 * 580,
            fim_ms: 500 + i as u64 * 580 + 500,
        })
        .collect();
    let a = audio(&falas, 20_000);
    let mut motor = MotorFalso::default();
    let mut t = LiveTranscriber::new(AudioSource::System, WindowConfig::default());
    t.push(0, &a);
    let segs = t.poll(&mut motor).unwrap();
    assert!(
        motor.chamadas >= 1,
        "a janela deveria ter sido cortada no silêncio"
    );
    assert!(!segs.is_empty());
}

fn falas_arbitrarias() -> impl Strategy<Value = Vec<(u64, u64, usize)>> {
    prop::collection::vec((40u64..4_000, 120u64..1_000, 0usize..PALAVRAS.len()), 1..60)
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(96))]

    /// INV-01 + INV-02 ponta a ponta no transcritor incremental: para qualquer
    /// sequência de falas (com palavras repetidas legítimas), tamanho de bloco e
    /// configuração de janela, os finais saem em ordem, sem sobreposição, com
    /// `start ≤ end`, e cada palavra aparece exatamente uma vez.
    #[test]
    fn inv01_inv02_transcritor_incremental(
        brutas in falas_arbitrarias(),
        bloco in 160usize..48_000,
        janela_max in 12_000u64..30_000,
        sobreposicao in 2_000u64..5_000,
    ) {
        let mut falas = Vec::new();
        let mut t = 300u64;
        for (pausa, dur, k) in brutas {
            t += pausa;
            falas.push(Fala { k, inicio_ms: t, fim_ms: t + dur });
            t += dur;
        }
        let total = t + 700;
        let cfg = WindowConfig { max_window_ms: janela_max, overlap_ms: sobreposicao, ..WindowConfig::default() };
        let (segs, _) = transcrever(&falas, total, cfg, bloco);
        let como_seg: Vec<Segment> = segs.iter().map(|s| seg(s.start_ms as i64, s.end_ms as i64, &s.text)).collect();
        assert_sem_sobreposicao(&como_seg)?;
        let esperado: Vec<String> = falas.iter().map(|f| PALAVRAS[f.k].to_string()).collect();
        prop_assert_eq!(palavras_inteiras(&segs), esperado);
    }
}
