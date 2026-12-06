//! Nível de sinal para o medidor do microfone (R1.2): ajuda a não escolher um cabo
//! virtual mudo por engano.

use serde::Serialize;

/// Piso do medidor: silêncio digital vira −100 dBFS em vez de −∞.
pub const FLOOR_DBFS: f32 = -100.0;

#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct SignalLevel {
    pub rms_dbfs: f32,
    pub peak_dbfs: f32,
}

impl SignalLevel {
    pub const SILENT: SignalLevel = SignalLevel {
        rms_dbfs: FLOOR_DBFS,
        peak_dbfs: FLOOR_DBFS,
    };
}

/// Amplitude linear (0..1) em dBFS, presa ao piso.
pub fn to_dbfs(amplitude: f32) -> f32 {
    if amplitude <= 0.0 || !amplitude.is_finite() {
        return FLOOR_DBFS;
    }
    (20.0 * amplitude.log10()).max(FLOOR_DBFS)
}

/// RMS e pico de um bloco mono.
pub fn measure(samples: &[f32]) -> SignalLevel {
    if samples.is_empty() {
        return SignalLevel::SILENT;
    }
    let sum_sq: f64 = samples.iter().map(|x| (*x as f64) * (*x as f64)).sum();
    let rms = (sum_sq / samples.len() as f64).sqrt() as f32;
    let peak = samples.iter().fold(0f32, |m, x| m.max(x.abs()));
    SignalLevel {
        rms_dbfs: to_dbfs(rms),
        peak_dbfs: to_dbfs(peak),
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn seno_de_amplitude_um_tem_rms_de_menos_3_dbfs() {
        let s: Vec<f32> = (0..16_000)
            .map(|n| (2.0 * std::f32::consts::PI * 440.0 * n as f32 / 16_000.0).sin())
            .collect();
        let l = measure(&s);
        assert!((l.rms_dbfs - (-3.0103)).abs() < 0.01, "{l:?}");
        assert!(l.peak_dbfs.abs() < 0.01);
    }

    #[test]
    fn silencio_e_vazio_ficam_no_piso() {
        assert_eq!(measure(&[0.0; 100]), SignalLevel::SILENT);
        assert_eq!(measure(&[]), SignalLevel::SILENT);
        assert_eq!(to_dbfs(f32::NAN), FLOOR_DBFS);
    }
}
