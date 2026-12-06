//! Formato do WebSocket `/v1/listen` do Deepgram (consultado em 2026-12-05):
//! <https://developers.deepgram.com/reference/speech-to-text/listen-streaming>.
//!
//! - Autenticação no handshake: cabeçalho `Authorization: Token <chave>`.
//! - Áudio: frames binários (aqui PCM `linear16`, little-endian, canais intercalados).
//! - Controle (frames de texto): `KeepAlive`, `Finalize`, `CloseStream`.
//! - Servidor: `Results`, `Metadata`, `UtteranceEnd`, `SpeechStarted`, erros.

use serde::Deserialize;

use crate::reconexao::{PalavraRel, ResultadoRel};

pub const URL_PADRAO: &str = "wss://api.deepgram.com/v1/listen";
/// Endpoint da União Europeia (mesmas chaves): <https://developers.deepgram.com/reference/custom-endpoints>.
pub const URL_UE: &str = "wss://api.eu.deepgram.com/v1/listen";

pub const KEEPALIVE: &str = r#"{"type":"KeepAlive"}"#;
pub const FINALIZE: &str = r#"{"type":"Finalize"}"#;
pub const CLOSE_STREAM: &str = r#"{"type":"CloseStream"}"#;

/// Parâmetros de consulta do `/v1/listen` que o spike usa.
#[derive(Clone, Debug, PartialEq)]
pub struct Parametros {
    pub modelo: String,
    pub idioma: String,
    pub taxa: u32,
    pub canais: u16,
    pub multicanal: bool,
    pub diarizar: bool,
    pub interinos: bool,
    pub endpointing_ms: Option<u32>,
    pub utterance_end_ms: Option<u32>,
    pub smart_format: bool,
    pub mip_opt_out: bool,
}

impl Default for Parametros {
    fn default() -> Self {
        Self {
            modelo: "nova-3".into(),
            idioma: "pt-BR".into(),
            taxa: 16_000,
            canais: 1,
            multicanal: false,
            diarizar: false,
            interinos: true,
            endpointing_ms: Some(300),
            utterance_end_ms: Some(1000),
            smart_format: true,
            // padrão: fora do programa de melhoria de modelo (sem retenção do áudio e do texto);
            // participar exige `--participar-mip`
            mip_opt_out: true,
        }
    }
}

fn codificar(v: &str) -> String {
    v.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => (b as char).to_string(),
            _ => format!("%{b:02X}"),
        })
        .collect()
}

impl Parametros {
    pub fn query(&self) -> String {
        let mut q: Vec<(&str, String)> = vec![
            ("model", self.modelo.clone()),
            ("language", self.idioma.clone()),
            ("encoding", "linear16".into()),
            ("sample_rate", self.taxa.to_string()),
            ("channels", self.canais.to_string()),
            ("multichannel", self.multicanal.to_string()),
            ("interim_results", self.interinos.to_string()),
            ("smart_format", self.smart_format.to_string()),
        ];
        if let Some(e) = self.endpointing_ms {
            q.push(("endpointing", e.to_string()));
        }
        // utterance_end_ms exige interim_results=true (docs/utterance-end)
        if let (Some(u), true) = (self.utterance_end_ms, self.interinos) {
            q.push(("utterance_end_ms", u.to_string()));
        }
        // `diarize=true` está obsoleto; no streaming, `diarize_model=latest` usa o diarizador v1
        // (docs/diarization). Não mandar os dois.
        if self.diarizar {
            q.push(("diarize_model", "latest".into()));
        }
        if self.mip_opt_out {
            q.push(("mip_opt_out", "true".into()));
        }
        q.iter().map(|(k, v)| format!("{k}={}", codificar(v))).collect::<Vec<_>>().join("&")
    }

    pub fn url(&self, base: &str) -> String {
        format!("{base}?{}", self.query())
    }

    /// Quantos canais de resultado o Deepgram devolve.
    pub fn canais_resultado(&self) -> usize {
        if self.multicanal { self.canais as usize } else { 1 }
    }
}

// ------------------------------------------------------------------- mensagens do servidor

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Palavra {
    pub word: String,
    pub start: f64,
    pub end: f64,
    #[serde(default)]
    pub confidence: f64,
    #[serde(default)]
    pub punctuated_word: Option<String>,
    #[serde(default)]
    pub speaker: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Alternativa {
    #[serde(default)]
    pub transcript: String,
    #[serde(default)]
    pub confidence: f64,
    #[serde(default)]
    pub words: Vec<Palavra>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct CanalResultado {
    #[serde(default)]
    pub alternatives: Vec<Alternativa>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Results {
    #[serde(default)]
    pub channel_index: Vec<usize>,
    pub start: f64,
    pub duration: f64,
    #[serde(default)]
    pub is_final: bool,
    #[serde(default)]
    pub speech_final: bool,
    #[serde(default)]
    pub from_finalize: bool,
    pub channel: CanalResultado,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct Metadata {
    #[serde(default)]
    pub request_id: Option<String>,
    #[serde(default)]
    pub duration: Option<f64>,
    #[serde(default)]
    pub channels: Option<u32>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct UtteranceEnd {
    #[serde(default)]
    pub channel: Vec<i64>,
    #[serde(default)]
    pub last_word_end: f64,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
pub struct ErroServidor {
    #[serde(default)]
    pub description: Option<String>,
    #[serde(default)]
    pub message: Option<String>,
    #[serde(default)]
    pub variant: Option<String>,
}

#[derive(Clone, Debug, Deserialize, PartialEq)]
#[serde(tag = "type")]
pub enum MensagemServidor {
    Results(Results),
    Metadata(Metadata),
    UtteranceEnd(UtteranceEnd),
    SpeechStarted,
    Error(ErroServidor),
    #[serde(other)]
    Outra,
}

impl Results {
    pub fn para_resultado(&self, conexao: u32) -> ResultadoRel {
        let alt = self.channel.alternatives.first();
        ResultadoRel {
            conexao,
            canal: self.channel_index.first().copied().unwrap_or(0),
            inicio_s: self.start,
            duracao_s: self.duration,
            is_final: self.is_final,
            speech_final: self.speech_final,
            transcricao: alt.map(|a| a.transcript.clone()).unwrap_or_default(),
            palavras: alt
                .map(|a| {
                    a.words
                        .iter()
                        .map(|w| PalavraRel {
                            texto: w.punctuated_word.clone().unwrap_or_else(|| w.word.clone()),
                            inicio_s: w.start,
                            fim_s: w.end,
                            falante: w.speaker,
                        })
                        .collect()
                })
                .unwrap_or_default(),
        }
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn query_padrao_tem_os_parametros_documentados() {
        let q = Parametros::default().query();
        assert_eq!(
            q,
            "model=nova-3&language=pt-BR&encoding=linear16&sample_rate=16000&channels=1&multichannel=false\
             &interim_results=true&smart_format=true&endpointing=300&utterance_end_ms=1000&mip_opt_out=true"
        );
    }

    #[test]
    fn url_padrao_fica_fora_do_programa_de_melhoria() {
        assert!(Parametros::default().url(URL_PADRAO).contains("mip_opt_out=true"));
        // participar exige escolha explícita
        let p = Parametros { mip_opt_out: false, ..Parametros::default() };
        assert!(!p.query().contains("mip_opt_out"));
    }

    #[test]
    fn utterance_end_some_sem_interinos() {
        let p = Parametros { interinos: false, ..Parametros::default() };
        assert!(!p.query().contains("utterance_end_ms"));
    }

    #[test]
    fn decodifica_results_do_exemplo_da_documentacao() {
        // forma do exemplo em docs/multichannel e docs/diarization (texto trocado por um sintético)
        let json = r#"{"type":"Results","channel_index":[1,2],"duration":1.5,"start":3.25,"is_final":true,
            "speech_final":false,"from_finalize":false,"metadata":{"request_id":"x"},
            "channel":{"alternatives":[{"transcript":"bom dia","confidence":0.98,
            "words":[{"word":"bom","start":3.3,"end":3.5,"confidence":0.9,"punctuated_word":"Bom","speaker":0},
                     {"word":"dia","start":3.6,"end":3.9,"confidence":0.9,"speaker":1}]}]}}"#;
        let MensagemServidor::Results(r) = serde_json::from_str(json).unwrap() else { panic!() };
        let rr = r.para_resultado(4);
        assert_eq!(rr.canal, 1);
        assert_eq!(rr.conexao, 4);
        assert_eq!(rr.inicio_s, 3.25);
        assert_eq!(rr.duracao_s, 1.5);
        assert!(rr.is_final && !rr.speech_final);
        assert_eq!(rr.palavras[0].texto, "Bom");
        assert_eq!(rr.palavras[1].texto, "dia");
        assert_eq!(rr.palavras[1].falante, Some(1));
    }

    #[test]
    fn decodifica_metadata_utterance_end_e_desconhecida() {
        let m: MensagemServidor = serde_json::from_str(
            r#"{"type":"Metadata","transaction_key":"deprecated","request_id":"8c8e","sha256":"e3b0","created":"2024-08-29T22:37:55.202Z","duration":0.0,"channels":0}"#,
        )
        .unwrap();
        assert!(matches!(m, MensagemServidor::Metadata(Metadata { request_id: Some(_), .. })));
        let u: MensagemServidor =
            serde_json::from_str(r#"{"channel":[0,1],"last_word_end":2.395,"type":"UtteranceEnd"}"#).unwrap();
        assert!(
            matches!(u, MensagemServidor::UtteranceEnd(UtteranceEnd { last_word_end, .. }) if last_word_end == 2.395)
        );
        let o: MensagemServidor = serde_json::from_str(r#"{"type":"Novidade","x":1}"#).unwrap();
        assert_eq!(o, MensagemServidor::Outra);
    }
}
