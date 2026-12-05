//! Execução do `whisper-cli` (binário oficial do whisper.cpp) e leitura da saída.

use std::path::{Path, PathBuf};
use std::process::Command;

use anyhow::{Context, Result, bail};

use crate::Segmento;
use crate::medicao::{Amostragem, executar_medindo};

/// Parâmetros de uma transcrição.
#[derive(Debug, Clone)]
pub struct Config {
    pub cli: PathBuf,
    pub modelo: PathBuf,
    pub idioma: String,
    pub threads: usize,
    /// Desliga a GPU (`-ng`) mesmo no binário CUDA.
    pub sem_gpu: bool,
    /// Argumentos extras repassados ao `whisper-cli` (ex.: `-bs 1`).
    pub extras: Vec<String>,
}

/// Tempos que o próprio whisper.cpp imprime em `whisper_print_timings`.
#[derive(Debug, Clone, Copy, Default, PartialEq, serde::Serialize)]
pub struct Tempos {
    pub carga_ms: f64,
    pub total_ms: f64,
}

#[derive(Debug, Clone, serde::Serialize)]
pub struct Resultado {
    pub segmentos: Vec<Segmento>,
    pub tempos: Tempos,
    pub medicao: Amostragem,
}

/// Transcreve `audio` e grava `<saida>.json`. Mede RAM/CPU do processo.
pub fn transcrever(cfg: &Config, audio: &Path, saida_sem_ext: &Path, medir_gpu: bool) -> Result<Resultado> {
    let mut cmd = Command::new(&cfg.cli);
    cmd.arg("-m")
        .arg(&cfg.modelo)
        .args(["-l", &cfg.idioma, "-t", &cfg.threads.to_string(), "-oj", "-of"])
        .arg(saida_sem_ext)
        .arg("-f")
        .arg(audio)
        .args(&cfg.extras);
    if cfg.sem_gpu {
        cmd.arg("-ng");
    }
    let (status, stderr, medicao) = executar_medindo(cmd, medir_gpu)?;
    if !status.success() {
        let fim: String = stderr.lines().rev().take(15).collect::<Vec<_>>().join("\n");
        bail!("whisper-cli falhou ({status}):\n{fim}");
    }
    let json_path = saida_sem_ext.with_extension("json");
    let json =
        std::fs::read_to_string(&json_path).with_context(|| format!("lendo {}", json_path.display()))?;
    Ok(Resultado { segmentos: ler_json(&json)?, tempos: ler_tempos(&stderr), medicao })
}

/// Lê os segmentos de `transcription[].offsets` (ms) e `.text` da saída `-oj`.
pub fn ler_json(json: &str) -> Result<Vec<Segmento>> {
    #[derive(serde::Deserialize)]
    struct Saida {
        transcription: Vec<Item>,
    }
    #[derive(serde::Deserialize)]
    struct Item {
        offsets: Offsets,
        text: String,
    }
    #[derive(serde::Deserialize)]
    struct Offsets {
        from: i64,
        to: i64,
    }
    let saida: Saida = serde_json::from_str(json).context("JSON do whisper-cli inválido")?;
    Ok(saida
        .transcription
        .into_iter()
        .map(|i| Segmento {
            inicio_ms: i.offsets.from,
            fim_ms: i.offsets.to,
            texto: i.text.trim().to_string(),
        })
        .collect())
}

/// Extrai `load time` e `total time` do stderr do `whisper-cli`.
pub fn ler_tempos(stderr: &str) -> Tempos {
    let mut t = Tempos::default();
    for linha in stderr.lines() {
        let Some(resto) = linha.strip_prefix("whisper_print_timings:") else { continue };
        let Some((nome, valor)) = resto.split_once('=') else { continue };
        let ms = valor.split_whitespace().next().and_then(|v| v.parse::<f64>().ok());
        match (nome.trim(), ms) {
            ("load time", Some(v)) => t.carga_ms = v,
            ("total time", Some(v)) => t.total_ms = v,
            _ => {}
        }
    }
    t
}

/// Junta o texto dos segmentos.
pub fn texto(segmentos: &[Segmento]) -> String {
    segmentos.iter().map(|s| s.texto.as_str()).collect::<Vec<_>>().join(" ")
}

#[cfg(test)]
mod testes {
    use super::*;

    #[test]
    fn le_json_do_whisper_cli() {
        let json = r#"{"result":{"language":"pt"},"transcription":[
            {"timestamps":{"from":"00:00:00,000","to":"00:00:02,460"},"offsets":{"from":0,"to":2460},"text":" Bom dia a todos!"},
            {"timestamps":{"from":"00:00:02,460","to":"00:00:07,880"},"offsets":{"from":2460,"to":7880},"text":" Vamos começar."}]}"#;
        let segs = ler_json(json).unwrap();
        assert_eq!(
            segs,
            vec![
                Segmento { inicio_ms: 0, fim_ms: 2460, texto: "Bom dia a todos!".into() },
                Segmento { inicio_ms: 2460, fim_ms: 7880, texto: "Vamos começar.".into() },
            ]
        );
    }

    #[test]
    fn le_tempos_do_stderr() {
        let stderr = "whisper_print_timings:     load time =   148.82 ms\n\
                      whisper_print_timings:   encode time =  1105.00 ms /     2 runs (   552.50 ms per run)\n\
                      whisper_print_timings:    total time =  3223.57 ms\n";
        assert_eq!(ler_tempos(stderr), Tempos { carga_ms: 148.82, total_ms: 3223.57 });
    }
}
