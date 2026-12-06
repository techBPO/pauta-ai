//! Recalcula o WER da transcrição completa a partir das saídas já gravadas em
//! `out/bench/` (sem retranscrever), com a normalização atual.
//!
//! Uso:
//!   cargo run --release --bin recalcular_wer
//!
//! Lê `out/bench/resultados.jsonl` (tempos, RAM, CPU e VRAM medidos) e, para cada linha,
//! a hipótese `out/bench/<amostra>-<modelo>-<backend><rotulo>.txt`. Imprime a tabela em
//! Markdown com o WER gravado e o recalculado.

mod comum;

use std::fs;

use anyhow::{Context, Result};
use whisper_ptbr::wer;

fn main() -> Result<()> {
    let dir = comum::raiz().join("out/bench");
    let jsonl = fs::read_to_string(dir.join("resultados.jsonl")).context("rode o bench antes")?;
    println!(
        "| amostra | modelo | backend | RTF (parede) | RTF (sem carga) | RAM pico (MB) | CPU média (núcleos / % máquina) | VRAM (MB) | WER gravado | WER recalculado (S/D/I) |"
    );
    println!("|---|---|---|---|---|---|---|---|---|---|");
    for linha in jsonl.lines().filter(|l| !l.trim().is_empty()) {
        let r: serde_json::Value = serde_json::from_str(linha)?;
        let txt = |k: &str| r[k].as_str().unwrap_or_default().to_string();
        let (amostra, modelo, backend, rotulo) =
            (txt("amostra"), txt("modelo"), txt("backend"), txt("rotulo"));
        let (_, ref_path) = comum::amostra(&amostra)?;
        let referencia = fs::read_to_string(ref_path)?;
        let hipotese = fs::read_to_string(dir.join(format!("{amostra}-{modelo}-{backend}{rotulo}.txt")))?;
        let e = wer::calcular(&referencia, &hipotese);
        let m = &r["medicao"];
        let vram = m["vram_pico_mb"].as_f64().map_or("–".to_string(), |v| format!("{v:.0}"));
        println!(
            "| {amostra} | {modelo} | {backend} | {:.3} | {:.3} | {:.0} | {:.1} / {:.0}% | {vram} | {:.1}% | {:.1}% ({}/{}/{}) |",
            r["rtf_parede"].as_f64().unwrap_or(f64::NAN),
            r["rtf_sem_carga"].as_f64().unwrap_or(f64::NAN),
            m["ram_pico_mb"].as_f64().unwrap_or(f64::NAN),
            m["cpu_media_nucleos"].as_f64().unwrap_or(f64::NAN),
            m["cpu_media_pct_maquina"].as_f64().unwrap_or(f64::NAN),
            r["wer"].as_f64().unwrap_or(f64::NAN) * 100.0,
            e.wer() * 100.0,
            e.substituicoes,
            e.delecoes,
            e.insercoes
        );
    }
    Ok(())
}
