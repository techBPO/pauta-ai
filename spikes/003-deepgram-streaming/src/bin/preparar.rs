//! Prepara as amostras (nada de áudio vai para o Git):
//!
//! ```text
//! preparar sintetico --saida data/sintetico [--duracao 120s] [--semente 7]
//! preparar estereo   --esquerdo mic.wav --direito sistema.wav --saida estereo.wav
//! preparar dialogo   --linhas data/tts/linhas --saida data/dialogo [--pausa-ms 400]
//! ```
//!
//! `dialogo` monta, a partir das falas geradas por `scripts/tts_dialogo.ps1` (arquivos
//! `NNN_A.wav` e `NNN_B.wav`), uma conversa em sequência: falas de A no microfone (canal 0),
//! falas de B no sistema (canal 1). Grava `mic.wav`, `sistema.wav`, `estereo.wav` (mic | sistema),
//! `mono.wav` (as duas vozes misturadas, para a diarização) e `referencia.json`.

use std::path::{Path, PathBuf};

use anyhow::{Context, bail, ensure};
use deepgram_streaming::audio::{
    Audio, Referencia, Trecho, escrever_wav, juntar_estereo, ler_wav, sintetico,
};
use deepgram_streaming::duracao_ms;

fn opcao(args: &[String], nome: &str) -> Option<String> {
    args.iter().position(|a| a == nome).and_then(|i| args.get(i + 1)).cloned()
}

fn obrigatoria(args: &[String], nome: &str) -> anyhow::Result<String> {
    opcao(args, nome).with_context(|| format!("falta {nome}"))
}

fn gravar_json(caminho: &Path, r: &Referencia) -> anyhow::Result<()> {
    std::fs::write(caminho, serde_json::to_string_pretty(r)?)?;
    Ok(())
}

fn cmd_sintetico(args: &[String]) -> anyhow::Result<()> {
    let saida = PathBuf::from(obrigatoria(args, "--saida")?);
    let duracao = opcao(args, "--duracao")
        .map(|d| duracao_ms(&d).context("--duracao inválida"))
        .transpose()?
        .unwrap_or(120_000);
    let semente: u64 = opcao(args, "--semente").map(|s| s.parse()).transpose()?.unwrap_or(7);
    std::fs::create_dir_all(&saida)?;
    for (nome, canais) in [("mono", 1u16), ("estereo", 2u16)] {
        let (audio, referencia) = sintetico(semente, duracao, canais, 16_000);
        escrever_wav(&saida.join(format!("{nome}.wav")), &audio)?;
        gravar_json(&saida.join(format!("referencia_{nome}.json")), &referencia)?;
        println!(
            "{nome}: {:.1} s, {} palavras sintéticas",
            audio.duracao_ms() / 1000.0,
            referencia.trechos.len()
        );
    }
    Ok(())
}

fn cmd_estereo(args: &[String]) -> anyhow::Result<()> {
    let esq = ler_wav(Path::new(&obrigatoria(args, "--esquerdo")?))?;
    let dir = ler_wav(Path::new(&obrigatoria(args, "--direito")?))?;
    let saida = PathBuf::from(obrigatoria(args, "--saida")?);
    let est = juntar_estereo(&esq, &dir)?;
    escrever_wav(&saida, &est)?;
    println!("estéreo: {:.1} s → {}", est.duracao_ms() / 1000.0, saida.display());
    Ok(())
}

fn cmd_dialogo(args: &[String]) -> anyhow::Result<()> {
    let linhas = PathBuf::from(obrigatoria(args, "--linhas")?);
    let saida = PathBuf::from(obrigatoria(args, "--saida")?);
    let pausa_ms: u64 = opcao(args, "--pausa-ms").map(|s| s.parse()).transpose()?.unwrap_or(400);
    let mut arquivos: Vec<PathBuf> = std::fs::read_dir(&linhas)?
        .filter_map(|e| e.ok().map(|e| e.path()))
        .filter(|p| p.extension().is_some_and(|x| x == "wav"))
        .collect();
    arquivos.sort();
    ensure!(!arquivos.is_empty(), "nenhum WAV em {}", linhas.display());

    let taxa = 16_000u32;
    let pausa = (pausa_ms * taxa as u64 / 1000) as usize;
    let mut mic: Vec<i16> = Vec::new();
    let mut sistema: Vec<i16> = Vec::new();
    let mut trechos = Vec::new();
    let mut cursor = pausa;
    for (i, arq) in arquivos.iter().enumerate() {
        let nome = arq.file_stem().unwrap().to_string_lossy().to_string();
        let falante = match nome.rsplit('_').next() {
            Some("A") => 'A',
            Some("B") => 'B',
            _ => bail!("nome inesperado: {nome} (esperado NNN_A.wav ou NNN_B.wav)"),
        };
        let fala = ler_wav(arq)?;
        ensure!(fala.canais == 1 && fala.taxa == taxa, "{}: esperado mono 16 kHz", arq.display());
        let canal = if falante == 'A' { 0 } else { 1 };
        let fim = cursor + fala.amostras.len();
        for buf in [&mut mic, &mut sistema] {
            if buf.len() < fim {
                buf.resize(fim, 0);
            }
        }
        let alvo = if canal == 0 { &mut mic } else { &mut sistema };
        alvo[cursor..fim].copy_from_slice(&fala.amostras);
        trechos.push(Trecho {
            canal,
            start_ms: (cursor as u64 * 1000 / taxa as u64) as i64,
            end_ms: (fim as u64 * 1000 / taxa as u64) as i64,
            rotulo: format!("{falante}:{i:03}"),
        });
        cursor = fim + pausa;
    }
    for buf in [&mut mic, &mut sistema] {
        buf.resize(cursor, 0);
    }
    let mic = Audio { taxa, canais: 1, amostras: mic };
    let sistema = Audio { taxa, canais: 1, amostras: sistema };
    let estereo = juntar_estereo(&mic, &sistema)?;
    let mono = estereo.para_mono();
    std::fs::create_dir_all(&saida)?;
    escrever_wav(&saida.join("mic.wav"), &mic)?;
    escrever_wav(&saida.join("sistema.wav"), &sistema)?;
    escrever_wav(&saida.join("estereo.wav"), &estereo)?;
    escrever_wav(&saida.join("mono.wav"), &mono)?;
    let referencia = Referencia {
        origem:
            "diálogo sintético: texto/dialogo.txt lido pela voz pt-BR do Windows (scripts/tts_dialogo.ps1)"
                .into(),
        taxa_amostragem: taxa,
        duracao_ms: mono.duracao_ms(),
        trechos,
    };
    gravar_json(&saida.join("referencia.json"), &referencia)?;
    println!(
        "diálogo: {} falas, {:.1} s → {}",
        referencia.trechos.len(),
        mono.duracao_ms() / 1000.0,
        saida.display()
    );
    Ok(())
}

fn main() -> anyhow::Result<()> {
    let args: Vec<String> = std::env::args().skip(1).collect();
    match args.first().map(String::as_str) {
        Some("sintetico") => cmd_sintetico(&args[1..]),
        Some("estereo") => cmd_estereo(&args[1..]),
        Some("dialogo") => cmd_dialogo(&args[1..]),
        _ => bail!(
            "uso: preparar (sintetico | estereo | dialogo) [opções]; veja o cabeçalho de src/bin/preparar.rs"
        ),
    }
}
