//! Normalização para 16 kHz mono (R1.1).
//!
//! O WASAPI entrega a captura já convertida pelo motor para 48 kHz (autoconvert, como
//! no S1), então basta decimar por um fator inteiro com um filtro passa-baixa FIR
//! (sinc janelado por Blackman). O filtro guarda estado entre pacotes: blocos de
//! qualquer tamanho dão a mesma saída que o sinal inteiro de uma vez.

use super::SAMPLE_RATE_16K;

/// Média dos canais de um buffer intercalado.
pub fn to_mono(interleaved: &[f32], channels: usize) -> Vec<f32> {
    if channels <= 1 {
        return interleaved.to_vec();
    }
    interleaved
        .chunks_exact(channels)
        .map(|q| q.iter().sum::<f32>() / channels as f32)
        .collect()
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, thiserror::Error)]
#[error("taxa de captura sem fator inteiro para 16 kHz: {0} Hz")]
pub struct UnsupportedRate(pub u32);

/// Decimador com fator inteiro (16, 32, 48 e 96 kHz → 16 kHz).
#[derive(Debug, Clone)]
pub struct Downsampler {
    factor: usize,
    taps: Vec<f32>,
    history: Vec<f32>,
    /// Amostras de entrada a pular antes da próxima saída.
    phase: usize,
}

/// Frequência de corte do passa-baixa (abaixo de Nyquist de 16 kHz = 8 kHz).
const CUTOFF_HZ: f64 = 7_000.0;
/// Coeficientes por fator de decimação (ordem do filtro = 32 × fator).
const TAPS_PER_FACTOR: usize = 32;

impl Downsampler {
    pub fn new(input_rate: u32) -> Result<Self, UnsupportedRate> {
        if input_rate < SAMPLE_RATE_16K || !input_rate.is_multiple_of(SAMPLE_RATE_16K) {
            return Err(UnsupportedRate(input_rate));
        }
        let factor = (input_rate / SAMPLE_RATE_16K) as usize;
        let taps = if factor == 1 {
            vec![1.0]
        } else {
            design_lowpass(input_rate, factor)
        };
        let history = vec![0.0; taps.len() - 1];
        Ok(Self {
            factor,
            taps,
            history,
            phase: 0,
        })
    }

    pub fn factor(&self) -> usize {
        self.factor
    }

    /// Esquece o estado (início de um novo período de captura).
    pub fn reset(&mut self) {
        self.history.iter_mut().for_each(|x| *x = 0.0);
        self.phase = 0;
    }

    pub fn process(&mut self, input: &[f32]) -> Vec<f32> {
        if self.factor == 1 {
            return input.to_vec();
        }
        let n = self.taps.len();
        let mut buf = std::mem::take(&mut self.history);
        buf.extend_from_slice(input);
        let mut out = Vec::with_capacity(input.len() / self.factor + 1);
        let mut j = n - 1 + self.phase;
        while j < buf.len() {
            let window = &buf[j + 1 - n..=j];
            out.push(window.iter().zip(&self.taps).map(|(x, h)| x * h).sum());
            j += self.factor;
        }
        self.phase = j - buf.len();
        self.history = buf[buf.len() - (n - 1)..].to_vec();
        out
    }

    /// `frames` amostras de silêncio (zeros inseridos numa lacuna).
    ///
    /// Depois de `taps` zeros o histórico do filtro também é só zero, então o resto
    /// da saída é zero e é calculado sem passar pelo filtro (lacunas de vários
    /// segundos não custam uma convolução por amostra).
    pub fn process_zeros(&mut self, frames: u64) -> Vec<f32> {
        if self.factor == 1 {
            return vec![0.0; frames as usize];
        }
        let n = self.taps.len() as u64;
        if frames <= 2 * n {
            return self.process(&vec![0.0; frames as usize]);
        }
        let mut out = self.process(&vec![0.0; n as usize]);
        let rest = frames - n;
        let phase = self.phase as u64;
        let factor = self.factor as u64;
        let count = if phase < rest {
            (rest - phase - 1) / factor + 1
        } else {
            0
        };
        out.resize(out.len() + count as usize, 0.0);
        self.phase = (phase + count * factor - rest) as usize;
        out
    }
}

/// Passa-baixa por sinc janelado (Blackman), ganho DC unitário.
fn design_lowpass(input_rate: u32, factor: usize) -> Vec<f32> {
    let len = TAPS_PER_FACTOR * factor + 1;
    let fc = CUTOFF_HZ / input_rate as f64;
    let m = (len - 1) as f64;
    let mut h: Vec<f64> = (0..len)
        .map(|i| {
            let x = i as f64 - m / 2.0;
            let sinc = if x == 0.0 {
                2.0 * fc
            } else {
                (2.0 * std::f64::consts::PI * fc * x).sin() / (std::f64::consts::PI * x)
            };
            let w = 0.42 - 0.5 * (2.0 * std::f64::consts::PI * i as f64 / m).cos()
                + 0.08 * (4.0 * std::f64::consts::PI * i as f64 / m).cos();
            sinc * w
        })
        .collect();
    let sum: f64 = h.iter().sum();
    h.iter_mut().for_each(|v| *v /= sum);
    h.into_iter().map(|v| v as f32).collect()
}

#[cfg(test)]
mod tests {
    use super::*;

    fn seno(freq: f32, rate: u32, n: usize) -> Vec<f32> {
        (0..n)
            .map(|i| (2.0 * std::f32::consts::PI * freq * i as f32 / rate as f32).sin())
            .collect()
    }

    fn rms(s: &[f32]) -> f32 {
        (s.iter().map(|x| x * x).sum::<f32>() / s.len() as f32).sqrt()
    }

    #[test]
    fn mono_e_a_media_dos_canais() {
        assert_eq!(to_mono(&[1.0, 3.0, -1.0, 1.0], 2), vec![2.0, 0.0]);
        assert_eq!(to_mono(&[0.5, -0.5], 1), vec![0.5, -0.5]);
    }

    #[test]
    fn um_segundo_a_48k_vira_16000_amostras_e_mantem_o_seno_de_1khz() {
        let mut d = Downsampler::new(48_000).unwrap();
        let s = d.process(&seno(1_000.0, 48_000, 48_000));
        assert_eq!(s.len(), 16_000);
        let meio = &s[2_000..14_000];
        assert!(
            (rms(meio) - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01,
            "rms = {}",
            rms(meio)
        );
        // 1 kHz a 16 kHz: período de 16 amostras.
        for n in 4_000..4_100 {
            assert!((meio[n] - meio[n + 16]).abs() < 0.01);
        }
    }

    #[test]
    fn frequencia_acima_de_8khz_e_atenuada_em_vez_de_virar_alias() {
        let mut d = Downsampler::new(48_000).unwrap();
        let s = d.process(&seno(12_000.0, 48_000, 48_000));
        assert!(
            rms(&s[2_000..14_000]) < 0.01,
            "12 kHz vazou: rms = {}",
            rms(&s[2_000..14_000])
        );
    }

    #[test]
    fn blocos_de_qualquer_tamanho_dao_a_mesma_saida() {
        let x = seno(440.0, 48_000, 10_000);
        let inteiro = Downsampler::new(48_000).unwrap().process(&x);
        let mut d = Downsampler::new(48_000).unwrap();
        let mut partes = Vec::new();
        for bloco in x.chunks(337) {
            partes.extend(d.process(bloco));
        }
        assert_eq!(inteiro.len(), partes.len());
        for (a, b) in inteiro.iter().zip(&partes) {
            assert!((a - b).abs() < 1e-6);
        }
    }

    #[test]
    fn zeros_rapidos_equivalem_a_filtrar_zeros() {
        for zeros in [0u64, 1, 50, 194, 195, 1_000, 7_201, 48_000] {
            let x = seno(440.0, 48_000, 1_001);
            let mut a = Downsampler::new(48_000).unwrap();
            let mut b = Downsampler::new(48_000).unwrap();
            let mut sa = a.process(&x);
            let mut sb = b.process(&x);
            sa.extend(a.process(&vec![0.0; zeros as usize]));
            sb.extend(b.process_zeros(zeros));
            sa.extend(a.process(&x));
            sb.extend(b.process(&x));
            assert_eq!(sa.len(), sb.len(), "zeros = {zeros}");
            for (p, q) in sa.iter().zip(&sb) {
                assert!((p - q).abs() < 1e-6, "zeros = {zeros}");
            }
        }
    }

    #[test]
    fn taxas_aceitas_e_recusadas() {
        assert_eq!(
            Downsampler::new(16_000).unwrap().process(&[0.1, 0.2]),
            vec![0.1, 0.2]
        );
        assert_eq!(Downsampler::new(96_000).unwrap().factor(), 6);
        assert_eq!(
            Downsampler::new(44_100).unwrap_err(),
            UnsupportedRate(44_100)
        );
        assert_eq!(Downsampler::new(8_000).unwrap_err(), UnsupportedRate(8_000));
    }
}
