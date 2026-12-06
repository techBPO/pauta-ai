//! Property test da INV-12 no log de eventos: para qualquer sequência de mensagens `Results`
//! (palavras aleatórias, parciais e finais, um ou dois canais, quedas no meio), as linhas que o
//! cliente grava em `eventos.jsonl` nunca contêm nenhuma palavra transcrita nem campo de texto.
//!
//! As palavras geradas sempre misturam letras e dígitos (`k3xq`, `9ab`…). No log, letras só
//! aparecem em nomes de campo e valores fixos (`tipo`, `parcial`, `true`…) e dígitos só em
//! números, sempre separados por `"`, `:` ou `,`; então uma palavra gerada só aparece no log se o
//! texto vazou. Também confere `"texto"` e `"transcript"` como chave.

use deepgram_streaming::cliente::linha_evento;
use deepgram_streaming::protocolo::MensagemServidor;
use deepgram_streaming::reconexao::Montador;
use proptest::prelude::*;
use serde_json::json;

#[derive(Clone, Debug)]
struct Msg {
    canal: usize,
    final_: bool,
    palavras: Vec<String>,
    queda_antes: bool,
}

fn palavra() -> impl Strategy<Value = String> {
    // pelo menos uma letra e um dígito, em qualquer ordem
    ("[a-z]{1,6}", "[0-9]{1,3}", "[a-z0-9]{0,4}", any::<bool>())
        .prop_map(|(l, d, r, ordem)| if ordem { format!("{l}{d}{r}") } else { format!("{d}{l}{r}") })
}

fn mensagens() -> impl Strategy<Value = (usize, Vec<Msg>)> {
    (1usize..=2).prop_flat_map(|canais| {
        let msg =
            (0..canais, any::<bool>(), prop::collection::vec(palavra(), 0..8), prop::bool::weighted(0.1))
                .prop_map(|(canal, final_, palavras, queda_antes)| Msg {
                    canal,
                    final_,
                    palavras,
                    queda_antes,
                });
        (Just(canais), prop::collection::vec(msg, 1..60))
    })
}

/// Monta o JSON de uma mensagem `Results` no formato documentado, com tempos relativos à conexão.
fn results_json(m: &Msg, canais: usize, inicio_s: f64) -> String {
    let mut t = inicio_s;
    let words: Vec<_> = m
        .palavras
        .iter()
        .map(|w| {
            let p = json!({"word": w, "start": t, "end": t + 0.2, "confidence": 0.9,
                           "punctuated_word": format!("{w}."), "speaker": 0});
            t += 0.25;
            p
        })
        .collect();
    json!({
        "type": "Results",
        "channel_index": [m.canal, canais],
        "start": inicio_s,
        "duration": t - inicio_s + 0.1,
        "is_final": m.final_,
        "speech_final": m.final_,
        "channel": {"alternatives": [{"transcript": m.palavras.join(" "), "confidence": 0.9, "words": words}]}
    })
    .to_string()
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, ..ProptestConfig::default() })]

    #[test]
    fn log_de_eventos_nunca_contem_texto_transcrito((canais, msgs) in mensagens()) {
        let mut montador = Montador::new(canais);
        let mut conexao = montador.nova_conexao(0.0);
        let mut t = vec![0.0f64; canais];
        let mut log = String::new();
        for m in &msgs {
            if m.queda_antes {
                // nova conexão: tempos recomeçam do zero, com offset arbitrário
                conexao = montador.nova_conexao(montador.confirmado_ms());
                t = vec![0.0; canais];
            }
            let json = results_json(m, canais, t[m.canal]);
            if m.final_ {
                t[m.canal] += 0.25 * m.palavras.len() as f64 + 0.1;
            }
            let MensagemServidor::Results(r) = serde_json::from_str(&json).unwrap() else { unreachable!() };
            let ev = montador.processar(&r.para_resultado(conexao));
            if let Some(linha) = linha_evento(&ev, conexao) {
                log.push_str(&linha);
                log.push('\n');
            }
        }
        for linha in log.lines() {
            let v: serde_json::Value = serde_json::from_str(linha).unwrap();
            prop_assert!(v.get("texto").is_none() && v.get("transcript").is_none(), "campo de texto: {linha}");
            prop_assert!(v.get("palavras").map(|p| p.is_u64()).unwrap_or(false), "palavras não é contagem: {linha}");
        }
        for m in &msgs {
            for w in &m.palavras {
                prop_assert!(!log.contains(w.as_str()), "palavra {w:?} vazou no log:\n{log}");
            }
        }
    }
}
