//! Detector simples de atividade de voz (R2.4): energia RMS por quadro de 30 ms com
//! "hangover" (a fala se estende alguns quadros depois de a energia cair, para não
//! cortar finais de palavra). Serve para duas coisas:
//! - pular janelas sem fala (não chama o Whisper; economiza CPU e evita alucinação
//!   em silêncio);
//! - cortar a janela num silêncio em vez de esperar os 30 s, reduzindo a latência.

use crate::capture::level::to_dbfs;

#[derive(Clone, Copy, Debug)]
pub struct Vad {
    /// Amostras por quadro (480 = 30 ms a 16 kHz).
    pub frame_samples: usize,
    /// Quadro com RMS acima disso é fala.
    pub threshold_dbfs: f32,
    /// Quadros de fala acrescentados depois do último quadro com energia.
    pub hangover_frames: usize,
}

impl Default for Vad {
    fn default() -> Self {
        Self {
            frame_samples: 480,
            threshold_dbfs: -45.0,
            hangover_frames: 8,
        }
    }
}

impl Vad {
    /// Um booleano por quadro (o último pode ser parcial): `true` = fala.
    pub fn speech_frames(&self, audio: &[f32]) -> Vec<bool> {
        let mut out = Vec::with_capacity(audio.len() / self.frame_samples + 1);
        let mut hang = 0usize;
        for frame in audio.chunks(self.frame_samples.max(1)) {
            let rms = (frame.iter().map(|x| x * x).sum::<f32>() / frame.len() as f32).sqrt();
            if to_dbfs(rms) > self.threshold_dbfs {
                hang = self.hangover_frames;
                out.push(true);
            } else if hang > 0 {
                hang -= 1;
                out.push(true);
            } else {
                out.push(false);
            }
        }
        out
    }

    pub fn has_speech(&self, audio: &[f32]) -> bool {
        self.speech_frames(audio).into_iter().any(|s| s)
    }

    /// Melhor ponto de corte (índice de amostra): o meio do último trecho de silêncio
    /// com pelo menos `min_silence_samples` cujo meio fica em `min_index` ou depois.
    /// `None` se não houver silêncio assim.
    pub fn best_cut(
        &self,
        audio: &[f32],
        min_index: usize,
        min_silence_samples: usize,
    ) -> Option<usize> {
        let frames = self.speech_frames(audio);
        let fs = self.frame_samples.max(1);
        let mut best = None;
        let mut i = 0usize;
        while i < frames.len() {
            if frames[i] {
                i += 1;
                continue;
            }
            let start = i;
            while i < frames.len() && !frames[i] {
                i += 1;
            }
            let (a, b) = (start * fs, (i * fs).min(audio.len()));
            let mid = a + (b - a) / 2;
            if b - a >= min_silence_samples && mid >= min_index {
                best = Some(mid);
            }
        }
        best
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    fn trecho(valor: f32, ms: usize) -> Vec<f32> {
        vec![valor; ms * 16]
    }

    #[test]
    fn silencio_nao_tem_fala_e_sinal_alto_tem() {
        let v = Vad::default();
        assert!(!v.has_speech(&trecho(0.0, 1_000)));
        assert!(
            !v.has_speech(&trecho(0.001, 1_000)),
            "−60 dBFS é ruído de fundo"
        );
        assert!(v.has_speech(&trecho(0.1, 60)));
    }

    #[test]
    fn hangover_estende_a_fala_depois_da_energia_cair() {
        let v = Vad::default();
        let mut a = trecho(0.2, 30);
        a.extend(trecho(0.0, 300));
        let f = v.speech_frames(&a);
        assert_eq!(f.len(), 11);
        assert!(
            f[..9].iter().all(|s| *s),
            "1 quadro de fala + 8 de hangover"
        );
        assert!(!f[9] && !f[10]);
    }

    #[test]
    fn corte_no_meio_do_ultimo_silencio_longo() {
        let v = Vad::default();
        let mut a = trecho(0.2, 1_000);
        a.extend(trecho(0.0, 1_200)); // silêncio de 1,2 s (menos o hangover)
        a.extend(trecho(0.2, 1_000));
        a.extend(trecho(0.0, 2_000));
        let corte = v.best_cut(&a, 0, 600 * 16).unwrap();
        // Último silêncio: de 3,2 s + 240 ms de hangover até 5,2 s → meio ≈ 4,33 s.
        assert!(
            (4_300 * 16..4_360 * 16).contains(&corte),
            "corte em {} ms",
            corte / 16
        );
        // Exigindo silêncio de 2 s, nenhum serve.
        assert_eq!(v.best_cut(&a, 0, 2_000 * 16), None);
        // Com mínimo depois do último silêncio, também não.
        assert_eq!(v.best_cut(&a, 5_000 * 16, 600 * 16), None);
    }
}
