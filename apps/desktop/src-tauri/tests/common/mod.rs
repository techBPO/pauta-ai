//! Utilitários compartilhados pelos testes de integração.
#![allow(dead_code)]

use pauta_desktop::stt::{Segment, SttEngine, SttError};

/// Amplitude base que codifica uma "palavra" no áudio sintético: a palavra `k`
/// é um trecho constante de valor `BASE + PASSO * k`.
pub const BASE: f32 = 0.2;
pub const PASSO: f32 = 0.001;

/// Vocabulário com repetições de propósito (palavras repetidas legítimas).
pub const PALAVRAS: [&str; 6] = ["sim", "pode", "repetir", "vamos", "votar", "agora"];

/// Uma fala sintética: palavra `k` de `inicio_ms` a `fim_ms` (tempo absoluto).
#[derive(Clone, Debug)]
pub struct Fala {
    pub k: usize,
    pub inicio_ms: u64,
    pub fim_ms: u64,
}

/// Áudio 16 kHz mono com as falas codificadas e zeros no resto.
pub fn audio(falas: &[Fala], total_ms: u64) -> Vec<f32> {
    let mut a = vec![0.0f32; (total_ms * 16) as usize];
    for f in falas {
        let v = BASE + PASSO * f.k as f32;
        for x in &mut a[(f.inicio_ms * 16) as usize..(f.fim_ms * 16) as usize] {
            *x = v;
        }
    }
    a
}

/// Motor falso: lê as palavras codificadas na janela. Palavra cortada por uma borda
/// da janela vira fragmento (`~`), como o Whisper faz com fala cortada.
pub struct MotorFalso {
    pub chamadas: usize,
    pub falhar_na_chamada: Option<usize>,
    pub vocabulario: &'static [&'static str],
}

impl Default for MotorFalso {
    fn default() -> Self {
        Self {
            chamadas: 0,
            falhar_na_chamada: None,
            vocabulario: &PALAVRAS,
        }
    }
}

impl SttEngine for MotorFalso {
    fn transcribe(&mut self, audio: &[f32]) -> Result<Vec<Segment>, SttError> {
        self.chamadas += 1;
        if self.falhar_na_chamada == Some(self.chamadas) {
            return Err(SttError::EngineFailed { exit_code: Some(1) });
        }
        let mut segs = Vec::new();
        let mut i = 0usize;
        while i < audio.len() {
            if audio[i] == 0.0 {
                i += 1;
                continue;
            }
            let v = audio[i];
            let ini = i;
            while i < audio.len() && audio[i] == v {
                i += 1;
            }
            let k = ((v - BASE) / PASSO).round() as usize;
            let cortada = ini == 0 || i == audio.len();
            let palavra = self.vocabulario[k % self.vocabulario.len()];
            let texto = if cortada {
                format!("~{palavra}")
            } else {
                palavra.to_string()
            };
            segs.push(Segment {
                start_ms: (ini / 16) as i64,
                end_ms: (i / 16) as i64,
                text: texto,
            });
        }
        Ok(segs)
    }
}
