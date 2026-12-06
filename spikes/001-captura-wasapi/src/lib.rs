//! Lógica pura do spike S1: detecção de lacunas, medição de deriva e
//! normalização de áudio. Nada aqui depende do WASAPI, então tudo roda em
//! `cargo test` sem dispositivo de áudio.

pub mod audio;
pub mod deriva;
pub mod lacunas;
pub mod quadros;

/// Unidades de 100 ns (a unidade dos timestamps QPC devolvidos pelo WASAPI) por segundo.
pub const HNS_POR_SEGUNDO: u64 = 10_000_000;
