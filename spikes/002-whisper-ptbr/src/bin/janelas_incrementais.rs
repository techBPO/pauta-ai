//! Harness de janelas incrementais com sobreposição e deduplicação.
//!
//! Uso:
//!   cargo run --release --bin janelas_incrementais -- --modelo small --backend cpu --amostra fleurs \
//!       --janela 20000 --sobreposicao 4000 --guarda 0 --tolerancia 300 --granularidade segmento --threads 6
//!
//! Corta o áudio em janelas (WAV em `out/incremental/<nome>/`), transcreve cada uma com o
//! whisper-cli, converte os tempos para absolutos e passa pelo `Deduplicador`. Reporta:
//! - WER incremental (deduplicado) e WER da concatenação ingênua das janelas;
//! - latência por janela: parede (inclui carregar o modelo, que o app faria uma vez só)
//!   e processamento (total − carga, do próprio whisper.cpp);
//! - se dá conta do tempo real: processamento por janela ÷ passo (janela − sobreposição).
//!
//! `--granularidade palavra` passa `-ml 1 -sow` ao whisper-cli (um segmento por palavra).

mod comum;

use std::fs;

use anyhow::{Result, ensure};
use whisper_ptbr::Segmento;
use whisper_ptbr::dedup::{Deduplicador, TOLERANCIA_PADRAO_MS};
use whisper_ptbr::janelas::planejar;
use whisper_ptbr::wer;
use whisper_ptbr::whisper::{self, Config};

fn main() -> Result<()> {
    let args = comum::Args::ler()?;
    let modelo = args.texto("modelo", "small");
    let backend = args.texto("backend", "cpu");
    let amostra = args.texto("amostra", "fleurs");
    let janela_ms: i64 = args.numero("janela", 20_000)?;
    let sobreposicao_ms: i64 = args.numero("sobreposicao", 4_000)?;
    let guarda_ms: i64 = args.numero("guarda", 0)?;
    let tolerancia_ms: i64 = args.numero("tolerancia", TOLERANCIA_PADRAO_MS)?;
    let threads: usize = args.numero("threads", 6)?;
    let granularidade = args.texto("granularidade", "segmento");

    let mut extras = args.extras.clone();
    match granularidade.as_str() {
        "segmento" => {}
        "palavra" => extras.extend(["-ml", "1", "-sow"].map(String::from)),
        outra => anyhow::bail!("granularidade desconhecida: {outra} (segmento, palavra)"),
    }

    let (audio, ref_path) = comum::amostra(&amostra)?;
    let pcm = comum::ler_wav(&audio)?;
    let total_ms = comum::duracao_ms(&pcm);
    let referencia = fs::read_to_string(&ref_path)?;
    let nome = format!(
        "{amostra}-{modelo}-{backend}-j{}-s{}-g{guarda_ms}-{granularidade}",
        janela_ms / 1000,
        sobreposicao_ms / 1000
    );
    let dir = comum::raiz().join("out/incremental").join(&nome);
    fs::create_dir_all(&dir)?;
    let cfg = Config {
        cli: comum::caminho_cli(&backend)?,
        modelo: comum::caminho_modelo(&modelo)?,
        idioma: "pt".into(),
        threads,
        sem_gpu: false,
        extras,
    };

    let plano = planejar(total_ms, janela_ms, sobreposicao_ms);
    let passo_ms = (janela_ms - sobreposicao_ms) as f64;
    let mut dedup = Deduplicador::new(sobreposicao_ms, guarda_ms).com_tolerancia(tolerancia_ms);
    let mut ingenuo: Vec<Segmento> = Vec::new();
    let mut por_janela = Vec::new();
    for (i, jn) in plano.iter().enumerate() {
        let a = (jn.inicio_ms * 16) as usize;
        let b = ((jn.fim_ms * 16) as usize).min(pcm.len());
        let wav = dir.join(format!("janela_{i:03}.wav"));
        comum::gravar_wav(&wav, &pcm[a..b])?;
        let r = whisper::transcrever(&cfg, &wav, &dir.join(format!("janela_{i:03}")), backend == "cuda")?;
        let segs: Vec<Segmento> = r
            .segmentos
            .iter()
            .map(|s| Segmento {
                inicio_ms: s.inicio_ms + jn.inicio_ms,
                fim_ms: s.fim_ms + jn.inicio_ms,
                texto: s.texto.clone(),
            })
            .collect();
        ingenuo.extend(segs.iter().cloned());
        let novos = dedup.adicionar_janela(*jn, &segs, i + 1 == plano.len());
        let proc_ms = r.tempos.total_ms - r.tempos.carga_ms;
        eprintln!(
            "janela {i:>3} [{:>6}..{:>6}] ms: parede {:>6.0} ms, processamento {:>6.0} ms, {} segmentos, {novos} finais novos",
            jn.inicio_ms,
            jn.fim_ms,
            r.medicao.parede_ms,
            proc_ms,
            segs.len()
        );
        por_janela.push(serde_json::json!({
            "indice": i, "inicio_ms": jn.inicio_ms, "fim_ms": jn.fim_ms,
            "parede_ms": r.medicao.parede_ms, "processamento_ms": proc_ms, "carga_ms": r.tempos.carga_ms,
            "ram_pico_mb": r.medicao.ram_pico_mb, "segmentos": segs.len(), "finais_novos": novos,
        }));
    }

    // INV-01 conferida também na saída real.
    for par in dedup.finais().windows(2) {
        ensure!(par[0].fim_ms <= par[1].inicio_ms, "INV-01 violada: {:?} / {:?}", par[0], par[1]);
    }

    let hip_dedup = whisper::texto(dedup.finais());
    let hip_ingenua = whisper::texto(&ingenuo);
    let e_dedup = wer::calcular(&referencia, &hip_dedup);
    let e_ingenua = wer::calcular(&referencia, &hip_ingenua);
    fs::write(dir.join("final.txt"), &hip_dedup)?;
    fs::write(dir.join("final.json"), serde_json::to_string_pretty(dedup.finais())?)?;

    let procs: Vec<f64> = por_janela.iter().map(|j| j["processamento_ms"].as_f64().unwrap_or(0.0)).collect();
    let paredes: Vec<f64> = por_janela.iter().map(|j| j["parede_ms"].as_f64().unwrap_or(0.0)).collect();
    let media = |v: &[f64]| v.iter().sum::<f64>() / v.len().max(1) as f64;
    let maximo = |v: &[f64]| v.iter().copied().fold(0.0, f64::max);
    // A última janela costuma ser menor; o pior caso considera só as janelas cheias.
    let resumo = serde_json::json!({
        "nome": nome, "amostra": amostra, "modelo": modelo, "backend": backend,
        "janela_ms": janela_ms, "sobreposicao_ms": sobreposicao_ms, "guarda_ms": guarda_ms, "tolerancia_ms": tolerancia_ms,
        "granularidade": granularidade, "threads": threads, "janelas": plano.len(),
        "processamento_medio_ms": media(&procs), "processamento_max_ms": maximo(&procs),
        "parede_media_ms": media(&paredes), "parede_max_ms": maximo(&paredes),
        "carga_vs_passo_medio": media(&procs) / passo_ms,
        "wer_incremental": e_dedup.wer(), "erros_incremental": e_dedup,
        "wer_concatenacao_ingenua": e_ingenua.wer(),
        "segmentos_finais": dedup.finais().len(), "segmentos_ingenuos": ingenuo.len(),
        "por_janela": por_janela,
    });
    fs::write(dir.join("resumo.json"), serde_json::to_string_pretty(&resumo)?)?;
    println!(
        "{nome}: {} janelas | processamento médio {:.0} ms (máx {:.0}) por passo de {:.0} ms -> {:.2} do tempo real | parede média {:.0} ms | WER incremental {:.1}% | WER concatenação ingênua {:.1}%",
        plano.len(),
        media(&procs),
        maximo(&procs),
        passo_ms,
        media(&procs) / passo_ms,
        media(&paredes),
        e_dedup.wer() * 100.0,
        e_ingenua.wer() * 100.0
    );
    Ok(())
}
