//! Benchmark da transcrição completa: modelo × backend × amostra.
//!
//! Uso:
//!   cargo run --release --bin bench -- --modelos base,small,turbo --backends cpu,cuda \
//!       --amostras fleurs,tts --threads 6 [-- <argumentos extras do whisper-cli>]
//!
//! Para cada combinação roda o whisper-cli uma vez sobre o áudio inteiro, mede tempo de
//! parede, RAM pico, CPU média (e VRAM no CUDA), calcula o WER contra a referência e
//! acrescenta uma linha em `out/bench/resultados.jsonl`.

mod comum;

use std::fs;
use std::io::Write;

use anyhow::Result;
use whisper_ptbr::wer;
use whisper_ptbr::whisper::{self, Config};

fn main() -> Result<()> {
    let args = comum::Args::ler()?;
    let modelos = args.lista("modelos", "base,small,turbo");
    let backends = args.lista("backends", "cpu");
    let amostras = args.lista("amostras", "fleurs,tts");
    let threads: usize = args.numero("threads", 6)?;
    let rotulo = args.texto("rotulo", "");

    let dir = comum::raiz().join("out/bench");
    fs::create_dir_all(&dir)?;
    let mut jsonl = fs::OpenOptions::new().create(true).append(true).open(dir.join("resultados.jsonl"))?;

    println!(
        "| amostra | modelo | backend | RTF (parede) | RTF (sem carga) | RAM pico (MB) | CPU média (núcleos / % máquina) | VRAM (MB) | WER |"
    );
    println!("|---|---|---|---|---|---|---|---|---|");
    for amostra in &amostras {
        let (audio, ref_path) = comum::amostra(amostra)?;
        let duracao_ms = comum::duracao_ms(&comum::ler_wav(&audio)?) as f64;
        let referencia = fs::read_to_string(&ref_path)?;
        for backend in &backends {
            for modelo in &modelos {
                let cfg = Config {
                    cli: comum::caminho_cli(backend)?,
                    modelo: comum::caminho_modelo(modelo)?,
                    idioma: "pt".into(),
                    threads,
                    sem_gpu: false,
                    extras: args.extras.clone(),
                };
                let nome = format!("{amostra}-{modelo}-{backend}{rotulo}");
                let r = match whisper::transcrever(&cfg, &audio, &dir.join(&nome), backend == "cuda") {
                    Ok(r) => r,
                    Err(e) => {
                        eprintln!("[falhou] {nome}: {e:#}");
                        continue;
                    }
                };
                let hipotese = whisper::texto(&r.segmentos);
                fs::write(dir.join(format!("{nome}.txt")), &hipotese)?;
                let erros = wer::calcular(&referencia, &hipotese);
                let rtf = r.medicao.parede_ms / duracao_ms;
                let rtf_sem_carga = (r.tempos.total_ms - r.tempos.carga_ms) / duracao_ms;
                let vram = r.medicao.vram_pico_mb.map_or("–".to_string(), |v| format!("{v:.0}"));
                println!(
                    "| {amostra} | {modelo} | {backend} | {rtf:.3} | {rtf_sem_carga:.3} | {:.0} | {:.1} / {:.0}% | {vram} | {:.1}% |",
                    r.medicao.ram_pico_mb,
                    r.medicao.cpu_media_nucleos,
                    r.medicao.cpu_media_pct_maquina,
                    erros.wer() * 100.0
                );
                let linha = serde_json::json!({
                    "amostra": amostra, "modelo": modelo, "backend": backend, "threads": threads,
                    "extras": args.extras, "rotulo": rotulo, "duracao_ms": duracao_ms,
                    "rtf_parede": rtf, "rtf_sem_carga": rtf_sem_carga,
                    "tempos_whisper": r.tempos, "medicao": r.medicao, "erros": erros, "wer": erros.wer(),
                });
                writeln!(jsonl, "{linha}")?;
            }
        }
    }
    Ok(())
}
