//! Normalização para 16 kHz mono.

use rubato::audioadapter_buffers::direct::SequentialSlice;
use rubato::{Fft, FixedSync, Resampler};

/// Taxa de saída da normalização.
pub const TAXA_NORMALIZADA: u32 = 16_000;

/// Média dos canais de um buffer intercalado.
pub fn para_mono(intercalado: &[f32], canais: usize) -> Vec<f32> {
    if canais <= 1 {
        return intercalado.to_vec();
    }
    intercalado
        .chunks_exact(canais)
        .map(|q| q.iter().sum::<f32>() / canais as f32)
        .collect()
}

/// Reamostra mono de `taxa_hz` para 16 kHz (FFT do rubato, razão fixa).
pub fn reamostrar_para_16k(mono: &[f32], taxa_hz: u32) -> Vec<f32> {
    if taxa_hz == TAXA_NORMALIZADA || mono.is_empty() {
        return mono.to_vec();
    }
    let mut r = Fft::<f32>::new(
        taxa_hz as usize,
        TAXA_NORMALIZADA as usize,
        1024,
        1,
        FixedSync::Input,
    )
    .expect("taxas válidas");
    let entrada = SequentialSlice::new(mono, 1, mono.len()).expect("buffer mono");
    r.process_all(&entrada, mono.len(), None)
        .expect("reamostragem")
        .take_data()
}

/// Converte para PCM 16 bits com saturação.
pub fn f32_para_i16(x: f32) -> i16 {
    (x.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn mono_e_a_media_dos_canais() {
        assert_eq!(para_mono(&[1.0, 3.0, -1.0, 1.0], 2), vec![2.0, 0.0]);
        assert_eq!(para_mono(&[0.5, -0.5], 1), vec![0.5, -0.5]);
    }

    #[test]
    fn conversao_para_i16_satura() {
        assert_eq!(f32_para_i16(0.0), 0);
        assert_eq!(f32_para_i16(1.0), 32767);
        assert_eq!(f32_para_i16(2.0), 32767);
        assert_eq!(f32_para_i16(-1.0), -32767);
        assert_eq!(f32_para_i16(-3.0), -32767);
        assert_eq!(f32_para_i16(0.5), 16384);
    }

    #[test]
    fn um_segundo_a_48k_vira_16000_amostras_e_mantem_o_seno_de_1khz() {
        let taxa = 48_000;
        let seno: Vec<f32> = (0..taxa)
            .map(|n| (2.0 * std::f32::consts::PI * 1000.0 * n as f32 / taxa as f32).sin())
            .collect();
        let saida = reamostrar_para_16k(&seno, taxa);
        assert_eq!(saida.len(), 16_000);
        // RMS de um seno de amplitude 1 é 1/sqrt(2) ~ 0,7071 (meio do sinal, longe das bordas).
        let meio = &saida[2000..14000];
        let rms = (meio.iter().map(|x| x * x).sum::<f32>() / meio.len() as f32).sqrt();
        assert!(
            (rms - std::f32::consts::FRAC_1_SQRT_2).abs() < 0.01,
            "rms = {rms}"
        );
        // 1 kHz a 16 kHz: período de 16 amostras, então x[n] ~ x[n+16].
        for n in 4000..4100 {
            assert!((meio[n] - meio[n + 16]).abs() < 0.01);
        }
    }

    #[test]
    fn um_segundo_a_44100_vira_16000_amostras() {
        assert_eq!(
            reamostrar_para_16k(&vec![0.0; 44_100], 44_100).len(),
            16_000
        );
    }
}
