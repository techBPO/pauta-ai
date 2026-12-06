//! Adaptador para o `whisper-cli` (binário oficial do whisper.cpp), como no S2.
//!
//! Cada janela vira um WAV temporário; o processo roda com `-ml 1 -sow` (uma palavra
//! por segmento, a granularidade recomendada pelo S2), `-oj` (JSON com tempos) e
//! `-np` (sem imprimir a transcrição). A saída do processo é descartada e nunca vai
//! para log nem para mensagens de erro (INV-12). O WAV e o JSON são apagados depois
//! de cada janela, com sucesso ou não (R1.6). Nenhuma chamada de rede (INV-04).

use std::ffi::OsString;
use std::fs;
use std::path::{Path, PathBuf};
use std::process::{Command, Stdio};

use super::{Segment, SttEngine, SttError};
use crate::capture::temp::write_wav_16k_mono;

#[derive(Clone, Debug)]
pub struct WhisperCli {
    pub cli: PathBuf,
    pub model: PathBuf,
    /// Pasta dos arquivos temporários de cada janela.
    pub work_dir: PathBuf,
    pub language: String,
    pub threads: usize,
}

impl WhisperCli {
    pub fn new(cli: PathBuf, model: PathBuf, work_dir: PathBuf) -> Self {
        let threads = std::thread::available_parallelism()
            .map(|n| n.get().clamp(1, 8))
            .unwrap_or(4);
        Self {
            cli,
            model,
            work_dir,
            language: "pt".into(),
            threads,
        }
    }

    /// Argumentos da chamada (sem o executável).
    pub fn args(&self, wav: &Path, out_base: &Path) -> Vec<OsString> {
        let mut a: Vec<OsString> = Vec::new();
        a.push("-m".into());
        a.push(self.model.clone().into());
        for s in [
            "-l",
            &self.language,
            "-t",
            &self.threads.to_string(),
            "-ml",
            "1",
            "-sow",
            "-oj",
            "-np",
            "-of",
        ] {
            a.push(s.into());
        }
        a.push(out_base.into());
        a.push("-f".into());
        a.push(wav.into());
        a
    }
}

/// Remove os arquivos da janela ao sair do escopo.
struct Cleanup(Vec<PathBuf>);

impl Drop for Cleanup {
    fn drop(&mut self) {
        for p in &self.0 {
            let _ = fs::remove_file(p);
        }
    }
}

impl SttEngine for WhisperCli {
    fn transcribe(&mut self, audio_16k: &[f32]) -> Result<Vec<Segment>, SttError> {
        if !self.cli.is_file() {
            return Err(SttError::EngineNotFound);
        }
        fs::create_dir_all(&self.work_dir)?;
        let id = uuid::Uuid::now_v7().simple().to_string();
        let wav = self.work_dir.join(format!("janela-{id}.wav"));
        let out_base = self.work_dir.join(format!("janela-{id}"));
        let json = out_base.with_extension("json");
        let _cleanup = Cleanup(vec![wav.clone(), json.clone()]);
        write_wav_16k_mono(&wav, audio_16k)?;

        let mut cmd = Command::new(&self.cli);
        cmd.args(self.args(&wav, &out_base))
            .stdin(Stdio::null())
            .stdout(Stdio::null())
            .stderr(Stdio::null());
        #[cfg(windows)]
        {
            use std::os::windows::process::CommandExt;
            const CREATE_NO_WINDOW: u32 = 0x0800_0000;
            cmd.creation_flags(CREATE_NO_WINDOW);
        }
        let status = cmd.status()?;
        if !status.success() {
            return Err(SttError::EngineFailed {
                exit_code: status.code(),
            });
        }
        parse_whisper_json(&fs::read_to_string(&json)?)
    }
}

/// Lê `transcription[].offsets` (ms) e `.text` da saída `-oj`.
pub fn parse_whisper_json(json: &str) -> Result<Vec<Segment>, SttError> {
    #[derive(serde::Deserialize)]
    struct Output {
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
    let out: Output = serde_json::from_str(json).map_err(|_| SttError::InvalidOutput)?;
    Ok(out
        .transcription
        .into_iter()
        .map(|i| Segment {
            start_ms: i.offsets.from,
            end_ms: i.offsets.to,
            text: i.text.trim().to_string(),
        })
        .filter(|s| !s.text.is_empty())
        .collect())
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn le_json_do_whisper_cli_por_palavra() {
        let json = r#"{"result":{"language":"pt"},"transcription":[
            {"timestamps":{"from":"00:00:00,000","to":"00:00:00,420"},"offsets":{"from":0,"to":420},"text":" Bom"},
            {"timestamps":{"from":"00:00:00,420","to":"00:00:00,700"},"offsets":{"from":420,"to":700},"text":" dia!"},
            {"timestamps":{"from":"00:00:00,700","to":"00:00:00,700"},"offsets":{"from":700,"to":700},"text":" "}]}"#;
        assert_eq!(
            parse_whisper_json(json).unwrap(),
            vec![
                Segment {
                    start_ms: 0,
                    end_ms: 420,
                    text: "Bom".into()
                },
                Segment {
                    start_ms: 420,
                    end_ms: 700,
                    text: "dia!".into()
                },
            ]
        );
    }

    #[test]
    fn json_invalido_vira_erro_sem_conteudo() {
        let e = parse_whisper_json("{ não é json").unwrap_err();
        assert!(matches!(e, SttError::InvalidOutput));
        assert!(!e.to_string().contains("json"));
    }

    #[test]
    fn argumentos_pedem_palavra_json_e_sem_impressao() {
        let w = WhisperCli::new("whisper-cli".into(), "m.bin".into(), "tmp".into());
        let a: Vec<String> = w
            .args(Path::new("j.wav"), Path::new("j"))
            .into_iter()
            .map(|s| s.into_string().unwrap())
            .collect();
        let pos = |x: &str| {
            a.iter()
                .position(|v| v == x)
                .unwrap_or_else(|| panic!("falta {x}"))
        };
        assert_eq!(a[pos("-m") + 1], "m.bin");
        assert_eq!(a[pos("-l") + 1], "pt");
        assert_eq!(a[pos("-ml") + 1], "1");
        assert_eq!(a[pos("-of") + 1], "j");
        assert_eq!(a[pos("-f") + 1], "j.wav");
        pos("-sow");
        pos("-oj");
        pos("-np");
    }

    #[test]
    fn executavel_ausente_e_erro_claro_e_nao_deixa_arquivos() {
        let dir = tempfile::tempdir().unwrap();
        let mut w = WhisperCli::new(
            dir.path().join("nao-existe.exe"),
            "m.bin".into(),
            dir.path().join("work"),
        );
        assert!(matches!(
            w.transcribe(&[0.0; 160]),
            Err(SttError::EngineNotFound)
        ));
        assert!(!dir.path().join("work").exists());
    }
}
