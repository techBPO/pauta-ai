//! WER da transcrição do Deepgram contra o texto do diálogo, com a normalização e o WER do S2.
//!
//! ```text
//! avaliar --transcricao out/r31-streaming/transcricao.jsonl --texto texto/dialogo.txt \
//!         --referencia data/dialogo/referencia.json [--derrubas 60000,150000]
//! ```
//!
//! Imprime só números (nunca o texto): WER global (S/D/I/N) e, por fala, o WER das palavras cujo
//! ponto médio cai na janela da fala (±300 ms). Com `--derrubas`, marca as falas que contêm o
//! instante de uma queda, para ver se a reconexão perdeu ou repetiu palavras ali.

use std::path::Path;

use anyhow::{Context, bail};
use deepgram_streaming::audio::Referencia;
use serde::Deserialize;
use serde_json::json;
use whisper_ptbr::normalizar::palavras;
use whisper_ptbr::wer::alinhar;

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct PalavraT {
    texto: String,
    start_ms: i64,
    end_ms: i64,
}

#[derive(Deserialize)]
#[serde(rename_all = "camelCase")]
struct FinalT {
    start_ms: i64,
    palavras: Vec<PalavraT>,
}

const FOLGA_MS: i64 = 300;

fn opcao(args: &[String], nome: &str) -> Option<String> {
    args.iter().position(|a| a == nome).and_then(|i| args.get(i + 1)).cloned()
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let transcricao = opcao(&args, "--transcricao").context("falta --transcricao")?;
    let texto = opcao(&args, "--texto").context("falta --texto")?;
    let referencia = opcao(&args, "--referencia").context("falta --referencia")?;
    let quedas: Vec<i64> = opcao(&args, "--derrubas")
        .map(|v| v.split(',').map(|x| x.trim().parse()).collect::<Result<_, _>>())
        .transpose()?
        .unwrap_or_default();

    let falas: Vec<String> = std::fs::read_to_string(&texto)?
        .lines()
        .map(str::trim)
        .filter(|l| !l.is_empty() && !l.starts_with('#'))
        .map(|l| l.split_once(':').map(|(_, t)| t.trim().to_string()).unwrap_or_default())
        .collect();
    let refe: Referencia = serde_json::from_slice(&std::fs::read(&referencia)?)?;
    if falas.len() != refe.trechos.len() {
        bail!("{} falas no texto e {} trechos na referência", falas.len(), refe.trechos.len());
    }

    let mut finais: Vec<FinalT> = Vec::new();
    for linha in std::fs::read_to_string(Path::new(&transcricao))?.lines() {
        finais.push(serde_json::from_str(linha)?);
    }
    finais.sort_by_key(|f| f.start_ms);
    let mut todas: Vec<&PalavraT> = finais.iter().flat_map(|f| f.palavras.iter()).collect();
    todas.sort_by_key(|p| p.start_ms);

    let ref_global: Vec<String> = falas.iter().flat_map(|f| palavras(f)).collect();
    let hip_global: Vec<String> = todas.iter().flat_map(|p| palavras(&p.texto)).collect();
    let g = alinhar(&ref_global, &hip_global);

    let mut por_fala = Vec::new();
    let mut fora = 0usize;
    let mut atribuidas = vec![Vec::<String>::new(); falas.len()];
    for p in &todas {
        let meio = (p.start_ms + p.end_ms) / 2;
        match refe.trechos.iter().position(|t| meio >= t.start_ms - FOLGA_MS && meio <= t.end_ms + FOLGA_MS) {
            Some(i) => atribuidas[i].extend(palavras(&p.texto)),
            None => fora += 1,
        }
    }
    for (i, (t, f)) in refe.trechos.iter().zip(&falas).enumerate() {
        let e = alinhar(&palavras(f), &atribuidas[i]);
        let queda = quedas.iter().any(|&q| q >= t.start_ms - FOLGA_MS && q <= t.end_ms + FOLGA_MS);
        por_fala.push(json!({
            "fala": i, "falante": t.rotulo.split(':').next(), "startMs": t.start_ms, "endMs": t.end_ms,
            "ref": e.referencia, "S": e.substituicoes, "D": e.delecoes, "I": e.insercoes,
            "wer": (e.wer() * 1000.0).round() / 1000.0, "contemQueda": queda
        }));
    }
    let saida = json!({
        "werGlobal": (g.wer() * 10000.0).round() / 10000.0,
        "S": g.substituicoes, "D": g.delecoes, "I": g.insercoes, "N": g.referencia,
        "palavrasHipotese": hip_global.len(),
        "palavrasForaDeFalas": fora,
        "porFala": por_fala,
    });
    println!("{}", serde_json::to_string_pretty(&saida)?);
    Ok(())
}
