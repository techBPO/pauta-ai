//! WAV PCM 16 bits: leitura, escrita, estéreo a partir de dois monos, mixagem e um sinal
//! sintético com "palavras" (rajadas de tom) em tempos conhecidos.

use std::collections::VecDeque;
use std::path::Path;

use anyhow::{Context, bail, ensure};
use serde::{Deserialize, Serialize};

use crate::reconexao::Quadro;

#[derive(Clone, Debug, PartialEq)]
pub struct Audio {
    pub taxa: u32,
    pub canais: u16,
    /// Amostras intercaladas quando há mais de um canal.
    pub amostras: Vec<i16>,
}

impl Audio {
    pub fn amostras_por_canal(&self) -> u64 {
        (self.amostras.len() / self.canais as usize) as u64
    }

    pub fn duracao_ms(&self) -> f64 {
        self.amostras_por_canal() as f64 * 1000.0 / self.taxa as f64
    }

    /// Corta em quadros de `quadro_ms` (o último pode ser menor).
    pub fn quadros(&self, quadro_ms: u32) -> VecDeque<Quadro> {
        let por_quadro = (self.taxa as usize * quadro_ms as usize / 1000).max(1) * self.canais as usize;
        self.amostras
            .chunks(por_quadro)
            .enumerate()
            .map(|(i, c)| Quadro {
                inicio: (i * por_quadro / self.canais as usize) as u64,
                amostras: c.to_vec(),
            })
            .collect()
    }

    /// Média dos canais (para mandar mono quando não se quer multicanal).
    pub fn para_mono(&self) -> Audio {
        if self.canais == 1 {
            return self.clone();
        }
        let n = self.canais as usize;
        let amostras = self
            .amostras
            .chunks(n)
            .map(|c| (c.iter().map(|&s| s as i32).sum::<i32>() / n as i32) as i16)
            .collect();
        Audio { taxa: self.taxa, canais: 1, amostras }
    }

    /// Um canal isolado, como mono.
    pub fn canal(&self, c: usize) -> Audio {
        let n = self.canais as usize;
        Audio {
            taxa: self.taxa,
            canais: 1,
            amostras: self.amostras.iter().skip(c).step_by(n).copied().collect(),
        }
    }
}

pub fn ler_wav(caminho: &Path) -> anyhow::Result<Audio> {
    let mut leitor =
        hound::WavReader::open(caminho).with_context(|| format!("abrindo {}", caminho.display()))?;
    let spec = leitor.spec();
    ensure!(
        spec.sample_format == hound::SampleFormat::Int && spec.bits_per_sample == 16,
        "{}: esperado PCM 16 bits (linear16)",
        caminho.display()
    );
    let amostras = leitor.samples::<i16>().collect::<Result<Vec<_>, _>>()?;
    Ok(Audio { taxa: spec.sample_rate, canais: spec.channels, amostras })
}

pub fn escrever_wav(caminho: &Path, audio: &Audio) -> anyhow::Result<()> {
    if let Some(dir) = caminho.parent() {
        std::fs::create_dir_all(dir)?;
    }
    let spec = hound::WavSpec {
        channels: audio.canais,
        sample_rate: audio.taxa,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(caminho, spec)?;
    for &s in &audio.amostras {
        w.write_sample(s)?;
    }
    w.finalize()?;
    Ok(())
}

/// Estéreo com `esquerdo` no canal 0 e `direito` no canal 1; o mais curto é completado com
/// silêncio.
pub fn juntar_estereo(esquerdo: &Audio, direito: &Audio) -> anyhow::Result<Audio> {
    if esquerdo.canais != 1 || direito.canais != 1 {
        bail!("juntar_estereo espera dois WAV mono");
    }
    if esquerdo.taxa != direito.taxa {
        bail!("taxas diferentes: {} e {}", esquerdo.taxa, direito.taxa);
    }
    let n = esquerdo.amostras.len().max(direito.amostras.len());
    let mut amostras = Vec::with_capacity(n * 2);
    for i in 0..n {
        amostras.push(esquerdo.amostras.get(i).copied().unwrap_or(0));
        amostras.push(direito.amostras.get(i).copied().unwrap_or(0));
    }
    Ok(Audio { taxa: esquerdo.taxa, canais: 2, amostras })
}

// ------------------------------------------------------------------------- referência

/// Trecho de referência: uma palavra sintética ou uma fala do diálogo, em tempo absoluto.
#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Trecho {
    pub canal: usize,
    pub start_ms: i64,
    pub end_ms: i64,
    pub rotulo: String,
}

#[derive(Clone, Debug, PartialEq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct Referencia {
    pub origem: String,
    pub taxa_amostragem: u32,
    pub duracao_ms: f64,
    pub trechos: Vec<Trecho>,
}

// --------------------------------------------------------------------------- sintético

/// Amplitude de pico da rajada de nível `n` (o servidor simulado recupera o nível pelo pico).
pub fn amplitude_do_nivel(nivel: u32) -> f64 {
    3000.0 + 1000.0 * nivel as f64
}

struct Xorshift(u64);
impl Xorshift {
    fn proximo(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn entre(&mut self, a: u64, b: u64) -> u64 {
        a + self.proximo() % (b - a + 1)
    }
}

/// Áudio sintético: em cada canal, "palavras" (rajadas de tom de 150–700 ms, nível 0–15)
/// separadas por silêncio de 100–1500 ms, com ruído de fundo baixo. Determinístico pela semente.
pub fn sintetico(semente: u64, duracao_ms: u64, canais: u16, taxa: u32) -> (Audio, Referencia) {
    let mut rng = Xorshift(semente.wrapping_mul(0x9E37_79B9_7F4A_7C15) | 1);
    let total = (duracao_ms * taxa as u64 / 1000) as usize;
    let mut amostras = vec![0i16; total * canais as usize];
    let mut trechos = Vec::new();
    for c in 0..canais as usize {
        let freq = 440.0 + 220.0 * c as f64;
        let mut t = rng.entre(200, 1200);
        let mut i = 0;
        while t + 800 < duracao_ms {
            let dur = rng.entre(150, 700);
            let nivel = (rng.proximo() % 16) as u32;
            let amp = amplitude_do_nivel(nivel);
            let ini = (t * taxa as u64 / 1000) as usize;
            let fim = ((t + dur) * taxa as u64 / 1000) as usize;
            for k in ini..fim.min(total) {
                let s = amp * (2.0 * std::f64::consts::PI * freq * k as f64 / taxa as f64).sin();
                amostras[k * canais as usize + c] = s as i16;
            }
            trechos.push(Trecho {
                canal: c,
                start_ms: t as i64,
                end_ms: (t + dur) as i64,
                rotulo: format!("c{c}w{i}n{nivel}"),
            });
            i += 1;
            t += dur + rng.entre(100, 1500);
        }
    }
    // ruído de fundo (±60) para o silêncio não ser zero exato
    for s in amostras.iter_mut() {
        if *s == 0 {
            *s = (rng.proximo() % 121) as i16 - 60;
        }
    }
    trechos.sort_by_key(|t| (t.start_ms, t.canal));
    let audio = Audio { taxa, canais, amostras };
    let referencia = Referencia {
        origem: format!("sintético (semente {semente}, rajadas de tom; sem fala)"),
        taxa_amostragem: taxa,
        duracao_ms: audio.duracao_ms(),
        trechos,
    };
    (audio, referencia)
}
