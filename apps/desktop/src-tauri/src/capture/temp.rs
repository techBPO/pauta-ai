//! Buffers temporários de áudio em disco (R1.6).
//!
//! Cada reunião ganha uma pasta própria sob a raiz temporária do app. O áudio fica ali
//! só enquanto é necessário (modo "processar ao encerrar" e janelas WAV do
//! whisper-cli) e é descartado por padrão: ao finalizar, ao cancelar, na falha e,
//! se nada disso acontecer, no `Drop`. Na inicialização, `cleanup_orphans` apaga o
//! que tiver sobrado de uma execução que caiu.

use std::fs::{self, File, OpenOptions};
use std::io::{self, BufWriter, Read, Seek, SeekFrom, Write};
use std::path::{Path, PathBuf};

use super::AudioSource;

/// Limite padrão de áudio guardado por fonte: 4 h a 16 kHz mono (~460 MB em PCM16;
/// o arquivo guarda f32, então ~920 MB por fonte). Defesa contra encher o disco numa
/// gravação esquecida aberta.
pub const DEFAULT_MAX_SAMPLES_PER_SOURCE: u64 = 4 * 3_600 * 16_000;

/// Pasta de áudio temporário de uma reunião.
#[derive(Debug)]
pub struct TempAudio {
    dir: PathBuf,
    /// Só vira `true` depois que a pasta saiu do disco de fato.
    discarded: bool,
    max_samples_per_source: u64,
}

fn safe_component(id: &str) -> bool {
    !id.is_empty() && id.len() <= 64 && id.chars().all(|c| c.is_ascii_alphanumeric() || c == '-')
}

impl TempAudio {
    pub fn create(root: &Path, meeting_id: &str) -> io::Result<Self> {
        if !safe_component(meeting_id) {
            return Err(io::Error::new(
                io::ErrorKind::InvalidInput,
                "id de reunião inválido",
            ));
        }
        let dir = root.join(meeting_id);
        fs::create_dir_all(&dir)?;
        Ok(Self {
            dir,
            discarded: false,
            max_samples_per_source: DEFAULT_MAX_SAMPLES_PER_SOURCE,
        })
    }

    /// Troca o limite de amostras guardadas por fonte (testes usam limites pequenos).
    pub fn with_max_samples_per_source(mut self, max: u64) -> Self {
        self.max_samples_per_source = max;
        self
    }

    /// A pasta já foi apagada do disco.
    pub fn is_discarded(&self) -> bool {
        self.discarded
    }

    pub fn path(&self) -> &Path {
        &self.dir
    }

    fn file(&self, source: AudioSource) -> PathBuf {
        self.dir.join(format!("{}.f32", source.as_str()))
    }

    /// Acrescenta amostras 16 kHz mono (f32 little-endian) ao arquivo da fonte. Se o
    /// total passaria do limite, nada é gravado e o erro é `FileTooLarge`.
    pub fn append(&self, source: AudioSource, samples: &[f32]) -> io::Result<()> {
        let total = self
            .len_samples(source)
            .saturating_add(samples.len() as u64);
        if total > self.max_samples_per_source {
            return Err(io::Error::new(
                io::ErrorKind::FileTooLarge,
                "limite do áudio temporário atingido",
            ));
        }
        let f = OpenOptions::new()
            .create(true)
            .append(true)
            .open(self.file(source))?;
        let mut w = BufWriter::new(f);
        for s in samples {
            w.write_all(&s.to_le_bytes())?;
        }
        w.flush()
    }

    pub fn len_samples(&self, source: AudioSource) -> u64 {
        fs::metadata(self.file(source))
            .map(|m| m.len() / 4)
            .unwrap_or(0)
    }

    pub fn read(
        &self,
        source: AudioSource,
        offset_samples: u64,
        len: usize,
    ) -> io::Result<Vec<f32>> {
        let mut f = match File::open(self.file(source)) {
            Ok(f) => f,
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(Vec::new()),
            Err(e) => return Err(e),
        };
        f.seek(SeekFrom::Start(offset_samples * 4))?;
        let mut bytes = Vec::with_capacity(len * 4);
        f.take(len as u64 * 4).read_to_end(&mut bytes)?;
        Ok(bytes
            .as_chunks::<4>()
            .0
            .iter()
            .map(|b| f32::from_le_bytes(*b))
            .collect())
    }

    /// Apaga a pasta e todo o áudio dela. Só marca como descartada depois que a
    /// remoção deu certo; se falhar, o erro volta e o `Drop` tenta de novo.
    pub fn discard(&mut self) -> io::Result<()> {
        remove_dir_if_exists(&self.dir)?;
        self.discarded = true;
        Ok(())
    }
}

impl Drop for TempAudio {
    fn drop(&mut self) {
        if !self.discarded {
            let _ = remove_dir_if_exists(&self.dir);
        }
    }
}

fn remove_dir_if_exists(dir: &Path) -> io::Result<()> {
    match fs::remove_dir_all(dir) {
        Err(e) if e.kind() != io::ErrorKind::NotFound => Err(e),
        _ => Ok(()),
    }
}

/// Apaga o áudio temporário de uma reunião pelo id (exclusão da reunião). Pasta
/// ausente não é erro; qualquer outra falha volta, porque o áudio ainda está no disco.
pub fn discard_meeting(root: &Path, meeting_id: &str) -> io::Result<()> {
    if !safe_component(meeting_id) {
        return Err(io::Error::new(
            io::ErrorKind::InvalidInput,
            "id de reunião inválido",
        ));
    }
    remove_dir_if_exists(&root.join(meeting_id))
}

/// Apaga tudo o que sobrou na raiz temporária (execução anterior que caiu).
pub fn cleanup_orphans(root: &Path) -> io::Result<usize> {
    let entries = match fs::read_dir(root) {
        Ok(e) => e,
        Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(0),
        Err(e) => return Err(e),
    };
    let mut removed = 0;
    for entry in entries {
        let path = entry?.path();
        if path.is_dir() {
            fs::remove_dir_all(&path)?;
        } else {
            fs::remove_file(&path)?;
        }
        removed += 1;
    }
    Ok(removed)
}

/// Grava WAV PCM 16 bits, 16 kHz, mono (a entrada do whisper-cli).
pub fn write_wav_16k_mono(path: &Path, samples: &[f32]) -> io::Result<()> {
    let data_len = (samples.len() * 2) as u32;
    let mut w = BufWriter::new(File::create(path)?);
    w.write_all(b"RIFF")?;
    w.write_all(&(36 + data_len).to_le_bytes())?;
    w.write_all(b"WAVEfmt ")?;
    w.write_all(&16u32.to_le_bytes())?;
    w.write_all(&1u16.to_le_bytes())?; // PCM
    w.write_all(&1u16.to_le_bytes())?; // mono
    w.write_all(&16_000u32.to_le_bytes())?;
    w.write_all(&32_000u32.to_le_bytes())?; // bytes por segundo
    w.write_all(&2u16.to_le_bytes())?; // bloco
    w.write_all(&16u16.to_le_bytes())?; // bits
    w.write_all(b"data")?;
    w.write_all(&data_len.to_le_bytes())?;
    for s in samples {
        w.write_all(&f32_to_i16(*s).to_le_bytes())?;
    }
    w.flush()
}

/// PCM 16 bits com saturação.
pub fn f32_to_i16(x: f32) -> i16 {
    (x.clamp(-1.0, 1.0) * 32767.0).round() as i16
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn append_e_read_preservam_as_amostras() {
        let root = tempfile::tempdir().unwrap();
        let t = TempAudio::create(root.path(), "0190f5c2-aaaa-7bbb-8ccc-123456789abc").unwrap();
        t.append(AudioSource::Microphone, &[0.1, -0.2]).unwrap();
        t.append(AudioSource::Microphone, &[0.3]).unwrap();
        assert_eq!(t.len_samples(AudioSource::Microphone), 3);
        assert_eq!(
            t.read(AudioSource::Microphone, 1, 10).unwrap(),
            vec![-0.2, 0.3]
        );
        assert!(t.read(AudioSource::System, 0, 10).unwrap().is_empty());
    }

    #[test]
    fn descartar_e_drop_apagam_a_pasta() {
        let root = tempfile::tempdir().unwrap();
        let t = TempAudio::create(root.path(), "a").unwrap();
        t.append(AudioSource::System, &[0.5]).unwrap();
        let dir = t.path().to_path_buf();
        let mut t = t;
        t.discard().unwrap();
        assert!(t.is_discarded());
        assert!(!dir.exists());
        {
            let t = TempAudio::create(root.path(), "b").unwrap();
            t.append(AudioSource::System, &[0.5]).unwrap();
        }
        assert!(!root.path().join("b").exists());
    }

    #[test]
    fn id_com_separador_de_caminho_e_recusado() {
        let root = tempfile::tempdir().unwrap();
        assert!(TempAudio::create(root.path(), "../fora").is_err());
        assert!(TempAudio::create(root.path(), "").is_err());
    }

    #[test]
    fn orfaos_sao_apagados() {
        let root = tempfile::tempdir().unwrap();
        fs::create_dir_all(root.path().join("x")).unwrap();
        fs::write(root.path().join("x").join("microphone.f32"), [0u8; 8]).unwrap();
        fs::write(root.path().join("solto.wav"), [0u8; 8]).unwrap();
        assert_eq!(cleanup_orphans(root.path()).unwrap(), 2);
        assert_eq!(fs::read_dir(root.path()).unwrap().count(), 0);
        assert_eq!(cleanup_orphans(&root.path().join("nao-existe")).unwrap(), 0);
    }

    #[test]
    fn cabecalho_wav_16k_mono_pcm16() {
        let dir = tempfile::tempdir().unwrap();
        let p = dir.path().join("x.wav");
        write_wav_16k_mono(&p, &[0.0, 1.0, -2.0]).unwrap();
        let b = fs::read(&p).unwrap();
        assert_eq!(b.len(), 44 + 6);
        assert_eq!(&b[0..4], b"RIFF");
        assert_eq!(u32::from_le_bytes(b[4..8].try_into().unwrap()), 42);
        assert_eq!(&b[8..16], b"WAVEfmt ");
        assert_eq!(u32::from_le_bytes(b[24..28].try_into().unwrap()), 16_000);
        assert_eq!(u16::from_le_bytes(b[22..24].try_into().unwrap()), 1);
        assert_eq!(&b[36..40], b"data");
        assert_eq!(i16::from_le_bytes([b[46], b[47]]), 32767);
        assert_eq!(i16::from_le_bytes([b[48], b[49]]), -32767);
    }

    /// Troca a pasta por um arquivo comum: `remove_dir_all` falha em qualquer SO e o
    /// caminho continua ocupado no disco.
    fn sabotar(dir: &Path) {
        fs::remove_dir_all(dir).unwrap();
        fs::write(dir, b"sobra").unwrap();
    }

    #[test]
    fn descarte_que_falha_propaga_o_erro_e_nao_marca_descartado() {
        let root = tempfile::tempdir().unwrap();
        let mut t = TempAudio::create(root.path(), "c").unwrap();
        let dir = t.path().to_path_buf();
        sabotar(&dir);
        assert!(t.discard().is_err());
        assert!(
            !t.is_discarded(),
            "não pode declarar descarte que não houve"
        );
        assert!(dir.exists());
        // Corrigido o problema, o descarte seguinte funciona.
        fs::remove_file(&dir).unwrap();
        fs::create_dir(&dir).unwrap();
        t.discard().unwrap();
        assert!(t.is_discarded());
        assert!(!dir.exists());
    }

    #[test]
    fn drop_tenta_de_novo_quando_o_descarte_falhou() {
        let root = tempfile::tempdir().unwrap();
        let dir;
        {
            let mut t = TempAudio::create(root.path(), "d").unwrap();
            t.append(AudioSource::Microphone, &[0.1]).unwrap();
            dir = t.path().to_path_buf();
            // Arquivo aberto sem FILE_SHARE_DELETE impede a remoção no Windows.
            #[cfg(windows)]
            let trava = {
                use std::os::windows::fs::OpenOptionsExt;
                OpenOptions::new()
                    .read(true)
                    .share_mode(1) // FILE_SHARE_READ
                    .open(dir.join("microphone.f32"))
                    .unwrap()
            };
            #[cfg(not(windows))]
            sabotar(&dir);
            assert!(t.discard().is_err());
            assert!(!t.is_discarded());
            #[cfg(windows)]
            drop(trava);
            #[cfg(not(windows))]
            {
                fs::remove_file(&dir).unwrap();
                fs::create_dir(&dir).unwrap();
            }
        }
        assert!(
            !dir.exists(),
            "o Drop tem de apagar o que o descarte deixou"
        );
    }

    #[test]
    fn exclusao_por_id_propaga_falha_e_aceita_pasta_ausente() {
        let root = tempfile::tempdir().unwrap();
        discard_meeting(root.path(), "nunca-gravou").unwrap();
        assert!(discard_meeting(root.path(), "../fora").is_err());
        let t = TempAudio::create(root.path(), "e").unwrap();
        let dir = t.path().to_path_buf();
        std::mem::forget(t);
        sabotar(&dir);
        assert!(discard_meeting(root.path(), "e").is_err());
        fs::remove_file(&dir).unwrap();
        fs::create_dir(&dir).unwrap();
        fs::write(dir.join("system.f32"), [0u8; 4]).unwrap();
        discard_meeting(root.path(), "e").unwrap();
        assert!(!dir.exists());
    }

    #[test]
    fn append_alem_do_limite_e_recusado_sem_gravar_nada() {
        let root = tempfile::tempdir().unwrap();
        let t = TempAudio::create(root.path(), "f")
            .unwrap()
            .with_max_samples_per_source(3);
        t.append(AudioSource::Microphone, &[0.1, 0.2]).unwrap();
        let e = t.append(AudioSource::Microphone, &[0.3, 0.4]).unwrap_err();
        assert_eq!(e.kind(), io::ErrorKind::FileTooLarge);
        assert_eq!(t.len_samples(AudioSource::Microphone), 2);
        t.append(AudioSource::Microphone, &[0.3]).unwrap();
        assert_eq!(t.len_samples(AudioSource::Microphone), 3);
        assert_eq!(DEFAULT_MAX_SAMPLES_PER_SOURCE, 230_400_000, "4 h a 16 kHz");
    }

    mod propriedades {
        use super::*;
        use proptest::prelude::*;

        proptest! {
            #![proptest_config(ProptestConfig::with_cases(32))]

            /// `is_discarded()` nunca mente: depois de `discard`, ele é `true`
            /// exatamente quando a pasta não existe mais, com ou sem falha.
            #[test]
            fn descartado_se_e_somente_se_a_pasta_saiu_do_disco(
                arquivos in 0usize..4,
                sabotado in any::<bool>(),
            ) {
                let root = tempfile::tempdir().unwrap();
                let mut t = TempAudio::create(root.path(), "p").unwrap();
                for (i, fonte) in AudioSource::ALL.into_iter().enumerate() {
                    if i < arquivos {
                        t.append(fonte, &[0.5]).unwrap();
                    }
                }
                let dir = t.path().to_path_buf();
                if sabotado {
                    sabotar(&dir);
                }
                let r = t.discard();
                prop_assert_eq!(r.is_ok(), t.is_discarded());
                prop_assert_eq!(t.is_discarded(), !dir.exists());
                prop_assert_eq!(r.is_ok(), !sabotado);
                if sabotado {
                    fs::remove_file(&dir).unwrap();
                }
            }

            /// O arquivo de uma fonte nunca passa do limite e cada `append` grava
            /// tudo ou nada.
            #[test]
            fn limite_nunca_e_ultrapassado(
                limite in 0u64..64,
                blocos in prop::collection::vec(0usize..24, 0..12),
            ) {
                let root = tempfile::tempdir().unwrap();
                let t = TempAudio::create(root.path(), "q")
                    .unwrap()
                    .with_max_samples_per_source(limite);
                let mut esperado = 0u64;
                for n in blocos {
                    let ok = t.append(AudioSource::System, &vec![0.25; n]).is_ok();
                    prop_assert_eq!(ok, esperado + n as u64 <= limite);
                    if ok {
                        esperado += n as u64;
                    }
                    prop_assert_eq!(t.len_samples(AudioSource::System), esperado);
                }
            }
        }
    }
}
