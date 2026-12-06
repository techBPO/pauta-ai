//! Spike S2 do Pauta: Whisper.cpp em português.
//!
//! - [`normalizar`]: normalização de texto pt-BR para o cálculo de WER.
//! - [`wer`]: WER por distância de edição entre palavras.
//! - [`janelas`]: plano de janelas com sobreposição.
//! - [`dedup`]: deduplicação das janelas em segmentos finais (INV-01).
//! - [`whisper`]: execução do `whisper-cli` e leitura da saída JSON.
//! - [`medicao`]: amostragem de RAM e CPU do processo filho.

pub mod dedup;
pub mod janelas;
pub mod medicao;
pub mod normalizar;
pub mod wer;
pub mod whisper;

/// Trecho transcrito com tempos absolutos em milissegundos, intervalo semiaberto `[inicio_ms, fim_ms)`.
#[derive(Debug, Clone, PartialEq, Eq, serde::Serialize, serde::Deserialize)]
pub struct Segmento {
    pub inicio_ms: i64,
    pub fim_ms: i64,
    pub texto: String,
}
