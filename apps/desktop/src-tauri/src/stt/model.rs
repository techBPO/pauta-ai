//! Catálogo e instalação do modelo Whisper (R2.2).
//!
//! O modelo só é habilitado depois de conferir o SHA-256 fixado no catálogo (os
//! mesmos hashes do spike S2). Arquivo corrompido é apagado, nunca usado. O download
//! grava num `.part`, é retomável (o hash do trecho já baixado é recalculado antes de
//! continuar) e informa o progresso. Depois de instalado, nada mais vai à rede
//! (INV-04): o download é a única chamada de rede do marco 002.
//!
//! O uso do modelo passa sempre por `ModelStore::open_verified`, que abre o arquivo,
//! calcula o SHA-256 lendo *desse mesmo handle* e devolve um `VerifiedModelGuard`.
//! Nenhuma verificação anterior é reaproveitada. No Windows o handle é aberto só com
//! `FILE_SHARE_READ`: enquanto o guard vive, o `whisper-cli` consegue ler o arquivo,
//! mas nenhum processo consegue escrever, apagar ou renomear o modelo (sem janela
//! TOCTOU entre conferir e usar). Em outros sistemas o motor recebe o caminho
//! `/proc/<pid>/fd/<fd>` (Linux), que aponta para o mesmo inode conferido mesmo que
//! o caminho original seja trocado.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufReader, Read, Write};
use std::path::{Path, PathBuf};
use std::sync::Mutex;
use std::sync::atomic::{AtomicBool, Ordering};

use serde::Serialize;
use sha2::{Digest, Sha256};

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct ModelSpec {
    pub name: &'static str,
    pub file_name: &'static str,
    pub url: &'static str,
    /// SHA-256 esperado, em hexadecimal minúsculo.
    pub sha256: &'static str,
    /// Tamanho aproximado, para a UI e para o progresso quando o servidor não informa.
    pub approx_size_bytes: u64,
}

/// Modelo padrão `small` (S2: WER 5,3% no FLEURS pt-BR, RTF 0,21 em CPU). Revisão do
/// Hugging Face fixada por commit para o arquivo não mudar por baixo.
pub const SMALL_MODEL: ModelSpec = ModelSpec {
    name: "small",
    file_name: "ggml-small.bin",
    url: "https://huggingface.co/ggerganov/whisper.cpp/resolve/5359861c739e955e79d9a303bcbc70fb988958b1/ggml-small.bin",
    sha256: "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b",
    approx_size_bytes: 487_601_967,
};

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum ModelStatus {
    NotInstalled,
    /// Arquivo presente, hash ainda não conferido nesta execução.
    Unverified,
    /// Hash conferido: pronto para uso offline.
    Ready,
}

#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct DownloadProgress {
    pub downloaded_bytes: u64,
    pub total_bytes: Option<u64>,
}

#[derive(Debug, thiserror::Error)]
pub enum ModelError {
    #[error("o modelo não está instalado")]
    NotInstalled,
    #[error("o arquivo do modelo está corrompido (SHA-256 não confere) e foi descartado")]
    ChecksumMismatch,
    #[error("download cancelado")]
    Cancelled,
    #[error("falha de rede ao baixar o modelo")]
    Network,
    #[error("erro de arquivo no modelo ({0:?})")]
    Io(io::ErrorKind),
}

impl ModelError {
    pub fn code(&self) -> &'static str {
        match self {
            ModelError::NotInstalled => "not_installed",
            ModelError::ChecksumMismatch => "checksum_mismatch",
            ModelError::Cancelled => "cancelled",
            ModelError::Network => "network",
            ModelError::Io(_) => "io_error",
        }
    }
}

impl From<io::Error> for ModelError {
    fn from(e: io::Error) -> Self {
        ModelError::Io(e.kind())
    }
}

const CHUNK: usize = 1 << 16;

fn to_hex(bytes: &[u8]) -> String {
    bytes.iter().map(|b| format!("{b:02x}")).collect()
}

fn hash_into(hasher: &mut Sha256, r: impl Read) -> io::Result<u64> {
    let mut r = BufReader::with_capacity(CHUNK, r);
    let mut buf = vec![0u8; CHUNK];
    let mut total = 0u64;
    loop {
        let n = r.read(&mut buf)?;
        if n == 0 {
            return Ok(total);
        }
        hasher.update(&buf[..n]);
        total += n as u64;
    }
}

/// SHA-256 de um arquivo, em hexadecimal minúsculo.
pub fn sha256_file(path: &Path) -> io::Result<String> {
    let mut h = Sha256::new();
    hash_into(&mut h, File::open(path)?)?;
    Ok(to_hex(&h.finalize()))
}

/// `FILE_SHARE_READ`: outros podem ler; ninguém escreve, apaga ou renomeia.
#[cfg(windows)]
const FILE_SHARE_READ: u32 = 0x0000_0001;

fn open_locked(path: &Path) -> io::Result<File> {
    #[cfg(windows)]
    {
        use std::os::windows::fs::OpenOptionsExt;
        OpenOptions::new()
            .read(true)
            .share_mode(FILE_SHARE_READ)
            .open(path)
    }
    #[cfg(not(windows))]
    {
        File::open(path)
    }
}

/// Modelo aberto, travado e com o SHA-256 conferido a partir do próprio handle.
/// Precisa ficar vivo enquanto o motor usa o modelo (a sessão inteira).
#[derive(Debug)]
pub struct VerifiedModelGuard {
    path: PathBuf,
    file: File,
}

impl VerifiedModelGuard {
    /// Caminho do arquivo conferido.
    pub fn path(&self) -> &Path {
        &self.path
    }

    /// Caminho que o motor deve abrir. No Linux, o link do handle conferido em
    /// `/proc`, imune a troca do arquivo original; nos demais, o próprio caminho
    /// (no Windows o handle já impede troca e escrita).
    pub fn engine_path(&self) -> PathBuf {
        #[cfg(target_os = "linux")]
        {
            use std::os::fd::AsRawFd;
            let p = PathBuf::from(format!(
                "/proc/{}/fd/{}",
                std::process::id(),
                self.file.as_raw_fd()
            ));
            if p.exists() {
                return p;
            }
        }
        let _ = &self.file;
        self.path.clone()
    }
}

/// Pasta de modelos do app.
pub struct ModelStore {
    dir: PathBuf,
    spec: ModelSpec,
    verified: Mutex<bool>,
}

impl ModelStore {
    pub fn new(dir: &Path, spec: ModelSpec) -> Self {
        Self {
            dir: dir.to_path_buf(),
            spec,
            verified: Mutex::new(false),
        }
    }

    pub fn spec(&self) -> ModelSpec {
        self.spec
    }

    pub fn path(&self) -> PathBuf {
        self.dir.join(self.spec.file_name)
    }

    fn part_path(&self) -> PathBuf {
        self.dir.join(format!("{}.part", self.spec.file_name))
    }

    fn set_verified(&self, v: bool) {
        if let Ok(mut g) = self.verified.lock() {
            *g = v;
        }
    }

    fn is_verified(&self) -> bool {
        self.verified.lock().map(|g| *g).unwrap_or(false)
    }

    pub fn status(&self) -> ModelStatus {
        if !self.path().is_file() {
            ModelStatus::NotInstalled
        } else if self.is_verified() {
            ModelStatus::Ready
        } else {
            ModelStatus::Unverified
        }
    }

    /// Abre o modelo, trava contra escrita/troca e confere o SHA-256 lendo do mesmo
    /// handle. Sempre recalcula: o estado `Ready` de uma verificação anterior nunca
    /// dispensa a conferência. Arquivo com hash errado é apagado e o erro é
    /// `ChecksumMismatch`.
    pub fn open_verified(&self) -> Result<VerifiedModelGuard, ModelError> {
        let path = self.path();
        let file = match open_locked(&path) {
            Ok(f) if f.metadata()?.is_file() => f,
            Ok(_) => {
                self.set_verified(false);
                return Err(ModelError::NotInstalled);
            }
            Err(e) if e.kind() == io::ErrorKind::NotFound => {
                self.set_verified(false);
                return Err(ModelError::NotInstalled);
            }
            Err(e) => {
                self.set_verified(false);
                return Err(e.into());
            }
        };
        let mut h = Sha256::new();
        hash_into(&mut h, &file)?;
        if to_hex(&h.finalize()) != self.spec.sha256 {
            self.set_verified(false);
            // O handle trava a remoção no Windows: fecha antes de apagar.
            drop(file);
            fs::remove_file(&path)?;
            return Err(ModelError::ChecksumMismatch);
        }
        self.set_verified(true);
        Ok(VerifiedModelGuard { path, file })
    }

    /// Bytes já baixados num download interrompido (para o cabeçalho `Range`).
    pub fn resume_offset(&self) -> u64 {
        fs::metadata(self.part_path()).map(|m| m.len()).unwrap_or(0)
    }

    /// Descarta o download parcial (servidor não aceitou retomar).
    pub fn discard_partial(&self) -> io::Result<()> {
        match fs::remove_file(self.part_path()) {
            Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
            _ => Ok(()),
        }
    }

    /// Continua o `.part` com o conteúdo de `reader`, confere o SHA-256 do arquivo
    /// inteiro e só então o instala. `total_bytes` é o tamanho final esperado.
    pub fn install_from_reader(
        &self,
        reader: impl Read,
        total_bytes: Option<u64>,
        progress: &mut dyn FnMut(DownloadProgress),
        cancel: &AtomicBool,
    ) -> Result<PathBuf, ModelError> {
        fs::create_dir_all(&self.dir)?;
        let part = self.part_path();
        let mut hasher = Sha256::new();
        let mut downloaded = match File::open(&part) {
            Ok(f) => hash_into(&mut hasher, f)?,
            Err(e) if e.kind() == io::ErrorKind::NotFound => 0,
            Err(e) => return Err(e.into()),
        };
        let mut out = OpenOptions::new().create(true).append(true).open(&part)?;
        progress(DownloadProgress {
            downloaded_bytes: downloaded,
            total_bytes,
        });
        let mut reader = reader;
        let mut buf = vec![0u8; CHUNK];
        loop {
            if cancel.load(Ordering::Relaxed) {
                out.flush()?;
                return Err(ModelError::Cancelled);
            }
            let n = match reader.read(&mut buf) {
                Ok(0) => break,
                Ok(n) => n,
                Err(e) if e.kind() == io::ErrorKind::Interrupted => continue,
                Err(_) => {
                    out.flush()?;
                    return Err(ModelError::Network);
                }
            };
            out.write_all(&buf[..n])?;
            hasher.update(&buf[..n]);
            downloaded += n as u64;
            progress(DownloadProgress {
                downloaded_bytes: downloaded,
                total_bytes,
            });
        }
        out.sync_all()?;
        drop(out);
        if to_hex(&hasher.finalize()) != self.spec.sha256 {
            fs::remove_file(&part)?;
            return Err(ModelError::ChecksumMismatch);
        }
        let path = self.path();
        fs::rename(&part, &path)?;
        self.set_verified(true);
        Ok(path)
    }

    /// Baixa o modelo do catálogo (retomando o `.part`, se houver) e instala.
    #[cfg(windows)]
    pub fn download(
        &self,
        progress: &mut dyn FnMut(DownloadProgress),
        cancel: &AtomicBool,
    ) -> Result<PathBuf, ModelError> {
        let offset = self.resume_offset();
        let mut req = ureq::get(self.spec.url);
        if offset > 0 {
            req = req.header("Range", &format!("bytes={offset}-"));
        }
        let resp = req.call().map_err(|_| ModelError::Network)?;
        let len = resp
            .headers()
            .get("content-length")
            .and_then(|v| v.to_str().ok())
            .and_then(|v| v.parse::<u64>().ok());
        let total = if resp.status().as_u16() == 206 {
            len.map(|l| l + offset)
        } else {
            // O servidor ignorou o Range: recomeça do zero.
            self.discard_partial()?;
            len
        };
        let total = total.or(Some(self.spec.approx_size_bytes));
        self.install_from_reader(resp.into_body().into_reader(), total, progress, cancel)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn sha256_de_vetores_conhecidos() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x");
        fs::write(&p, b"").unwrap();
        assert_eq!(
            sha256_file(&p).unwrap(),
            "e3b0c44298fc1c149afbf4c8996fb92427ae41e4649b934ca495991b7852b855"
        );
        fs::write(&p, b"abc").unwrap();
        assert_eq!(
            sha256_file(&p).unwrap(),
            "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad"
        );
    }
}
