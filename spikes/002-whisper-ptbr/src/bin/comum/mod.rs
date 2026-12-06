//! Utilidades compartilhadas pelos binários do spike (caminhos, argumentos, áudio).
#![allow(dead_code)] // cada binário usa uma parte.

use std::collections::HashMap;
use std::path::{Path, PathBuf};

use anyhow::{Context, Result, bail};

/// Argumentos no formato `--chave valor`; o que vem depois de `--` vai para o whisper-cli.
pub struct Args {
    valores: HashMap<String, String>,
    pub extras: Vec<String>,
}

impl Args {
    pub fn ler() -> Result<Self> {
        let mut valores = HashMap::new();
        let mut extras = Vec::new();
        let mut it = std::env::args().skip(1);
        while let Some(a) = it.next() {
            if a == "--" {
                extras.extend(it.by_ref());
                break;
            }
            let Some(chave) = a.strip_prefix("--") else { bail!("argumento inesperado: {a}") };
            let valor = it.next().with_context(|| format!("falta valor para --{chave}"))?;
            valores.insert(chave.to_string(), valor);
        }
        Ok(Self { valores, extras })
    }

    pub fn texto(&self, chave: &str, padrao: &str) -> String {
        self.valores.get(chave).cloned().unwrap_or_else(|| padrao.to_string())
    }

    pub fn lista(&self, chave: &str, padrao: &str) -> Vec<String> {
        self.texto(chave, padrao).split(',').map(|s| s.trim().to_string()).filter(|s| !s.is_empty()).collect()
    }

    pub fn numero<T: std::str::FromStr>(&self, chave: &str, padrao: T) -> Result<T> {
        match self.valores.get(chave) {
            Some(v) => v.parse().ok().with_context(|| format!("--{chave} inválido: {v}")),
            None => Ok(padrao),
        }
    }
}

/// Raiz do spike (onde fica o Cargo.toml).
pub fn raiz() -> PathBuf {
    PathBuf::from(env!("CARGO_MANIFEST_DIR"))
}

pub fn caminho_modelo(nome: &str) -> Result<PathBuf> {
    let arquivo = match nome {
        "base" => "ggml-base.bin",
        "small" => "ggml-small.bin",
        "turbo" => "ggml-large-v3-turbo.bin",
        "turbo-q5_0" => "ggml-large-v3-turbo-q5_0.bin",
        outro => bail!("modelo desconhecido: {outro} (base, small, turbo, turbo-q5_0)"),
    };
    Ok(raiz().join("models").join(arquivo))
}

pub fn caminho_cli(backend: &str) -> Result<PathBuf> {
    match backend {
        "cpu" | "cuda" => Ok(raiz().join("bin").join(backend).join("Release").join("whisper-cli.exe")),
        outro => bail!("backend desconhecido: {outro} (cpu, cuda)"),
    }
}

/// (áudio, referência) de cada amostra.
pub fn amostra(nome: &str) -> Result<(PathBuf, PathBuf)> {
    let r = raiz();
    match nome {
        "fleurs" => Ok((r.join("data/fleurs/amostra.wav"), r.join("data/fleurs/amostra.ref.txt"))),
        "tts" => Ok((r.join("data/tts/reuniao_sintetica.wav"), r.join("texto/reuniao_sintetica.txt"))),
        outro => bail!("amostra desconhecida: {outro} (fleurs, tts)"),
    }
}

/// Lê WAV PCM 16 bits mono 16 kHz.
pub fn ler_wav(caminho: &Path) -> Result<Vec<i16>> {
    let mut r = hound::WavReader::open(caminho).with_context(|| format!("abrindo {}", caminho.display()))?;
    let spec = r.spec();
    if spec.channels != 1 || spec.sample_rate != 16_000 || spec.bits_per_sample != 16 {
        bail!("{}: esperado 16 kHz mono 16 bits, veio {spec:?}", caminho.display());
    }
    Ok(r.samples::<i16>().collect::<Result<_, _>>()?)
}

pub fn gravar_wav(caminho: &Path, amostras: &[i16]) -> Result<()> {
    let spec = hound::WavSpec {
        channels: 1,
        sample_rate: 16_000,
        bits_per_sample: 16,
        sample_format: hound::SampleFormat::Int,
    };
    let mut w = hound::WavWriter::create(caminho, spec)?;
    for &a in amostras {
        w.write_sample(a)?;
    }
    w.finalize()?;
    Ok(())
}

pub fn duracao_ms(amostras: &[i16]) -> i64 {
    amostras.len() as i64 * 1000 / 16_000
}
