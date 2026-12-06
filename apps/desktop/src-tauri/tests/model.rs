//! Modelo Whisper: o arquivo só é habilitado depois de conferir o SHA-256 (R2.2);
//! arquivo corrompido é rejeitado e removido; o download é retomável e informa o
//! progresso.
//!
//! O modelo real tem ~488 MB; aqui um catálogo de teste usa o conteúdo `abc`, cujo
//! SHA-256 é o vetor de teste publicado no FIPS 180-2.

use std::io::Cursor;
use std::sync::atomic::AtomicBool;

use pauta_desktop::stt::model::{
    DownloadProgress, ModelError, ModelSpec, ModelStatus, ModelStore, SMALL_MODEL,
};

const SHA_ABC: &str = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

fn spec_abc() -> ModelSpec {
    ModelSpec {
        name: "teste",
        file_name: "ggml-teste.bin",
        url: "https://example.invalid/ggml-teste.bin",
        sha256: SHA_ABC,
        approx_size_bytes: 3,
    }
}

#[test]
fn catalogo_do_small_fixa_arquivo_url_e_hash_do_spike_s2() {
    assert_eq!(SMALL_MODEL.name, "small");
    assert_eq!(SMALL_MODEL.file_name, "ggml-small.bin");
    assert_eq!(
        SMALL_MODEL.sha256,
        "1be3a9b2063867b937e64e2ec7483364a79917e157fa98c5d94b5c1fffea987b"
    );
    assert!(
        SMALL_MODEL
            .url
            .starts_with("https://huggingface.co/ggerganov/whisper.cpp/resolve/")
    );
    assert!(SMALL_MODEL.url.ends_with("/ggml-small.bin"));
}

#[test]
fn modelo_ausente_nao_esta_instalado() {
    let dir = tempfile::tempdir().unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    assert_eq!(store.status(), ModelStatus::NotInstalled);
    assert!(matches!(
        store.open_verified(),
        Err(ModelError::NotInstalled)
    ));
}

#[test]
fn modelo_valido_passa_na_verificacao() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("ggml-teste.bin"), b"abc").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let guard = store.open_verified().expect("hash confere");
    assert_eq!(guard.path(), dir.path().join("ggml-teste.bin"));
    assert_eq!(store.status(), ModelStatus::Ready);
}

#[test]
fn modelo_corrompido_e_rejeitado_e_removido() {
    let dir = tempfile::tempdir().unwrap();
    let arquivo = dir.path().join("ggml-teste.bin");
    std::fs::write(&arquivo, b"abd").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    assert!(matches!(
        store.open_verified(),
        Err(ModelError::ChecksumMismatch)
    ));
    assert!(
        !arquivo.exists(),
        "arquivo corrompido não pode ficar no disco"
    );
    assert_eq!(store.status(), ModelStatus::NotInstalled);
}

#[test]
fn instalar_a_partir_do_stream_confere_hash_e_informa_progresso() {
    let dir = tempfile::tempdir().unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let mut eventos: Vec<DownloadProgress> = Vec::new();
    let cancelar = AtomicBool::new(false);
    let caminho = store
        .install_from_reader(
            Cursor::new(b"abc".to_vec()),
            Some(3),
            &mut |p| eventos.push(p),
            &cancelar,
        )
        .expect("instala");
    assert_eq!(std::fs::read(&caminho).unwrap(), b"abc");
    let ultimo = eventos.last().unwrap();
    assert_eq!((ultimo.downloaded_bytes, ultimo.total_bytes), (3, Some(3)));
    assert!(!dir.path().join("ggml-teste.bin.part").exists());
    assert_eq!(store.status(), ModelStatus::Ready);
}

#[test]
fn stream_corrompido_e_descartado_e_nunca_vira_modelo() {
    let dir = tempfile::tempdir().unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let r = store.install_from_reader(
        Cursor::new(b"xyz".to_vec()),
        Some(3),
        &mut |_| {},
        &AtomicBool::new(false),
    );
    assert!(matches!(r, Err(ModelError::ChecksumMismatch)));
    assert!(!dir.path().join("ggml-teste.bin").exists());
    assert!(!dir.path().join("ggml-teste.bin.part").exists());
}

#[test]
fn download_retomado_continua_do_arquivo_parcial() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("ggml-teste.bin.part"), b"ab").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    assert_eq!(store.resume_offset(), 2);
    let mut ultimo = None;
    store
        .install_from_reader(
            Cursor::new(b"c".to_vec()),
            Some(3),
            &mut |p| ultimo = Some(p),
            &AtomicBool::new(false),
        )
        .expect("retoma e confere o hash do arquivo inteiro");
    assert_eq!(ultimo.unwrap().downloaded_bytes, 3);
    assert_eq!(
        std::fs::read(dir.path().join("ggml-teste.bin")).unwrap(),
        b"abc"
    );
}

#[test]
fn cancelar_mantem_o_parcial_para_retomar_e_nao_instala() {
    let dir = tempfile::tempdir().unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let r = store.install_from_reader(
        Cursor::new(b"abc".to_vec()),
        Some(3),
        &mut |_| {},
        &AtomicBool::new(true),
    );
    assert!(matches!(r, Err(ModelError::Cancelled)));
    assert!(!dir.path().join("ggml-teste.bin").exists());
}

#[test]
fn verificacao_nunca_reaproveita_o_resultado_anterior() {
    let dir = tempfile::tempdir().unwrap();
    let arquivo = dir.path().join("ggml-teste.bin");
    std::fs::write(&arquivo, b"abc").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    drop(store.open_verified().expect("hash confere"));
    assert_eq!(store.status(), ModelStatus::Ready);
    // Trocado por baixo depois de uma verificação bem-sucedida.
    std::fs::write(&arquivo, b"abd").unwrap();
    assert!(matches!(
        store.open_verified(),
        Err(ModelError::ChecksumMismatch)
    ));
    assert!(!arquivo.exists());
    assert_eq!(store.status(), ModelStatus::NotInstalled);
}

/// No Windows, enquanto o guard vive, o modelo pode ser lido (pelo whisper-cli) mas
/// não pode ser sobrescrito, apagado nem renomeado.
#[cfg(windows)]
#[test]
fn guard_trava_escrita_remocao_e_troca_mas_deixa_ler() {
    let dir = tempfile::tempdir().unwrap();
    let arquivo = dir.path().join("ggml-teste.bin");
    std::fs::write(&arquivo, b"abc").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let guard = store.open_verified().expect("hash confere");
    assert!(std::fs::write(&arquivo, b"abd").is_err());
    assert!(std::fs::remove_file(&arquivo).is_err());
    assert!(std::fs::rename(&arquivo, dir.path().join("outro.bin")).is_err());
    assert_eq!(std::fs::read(guard.engine_path()).unwrap(), b"abc");
    drop(guard);
    std::fs::write(&arquivo, b"abd").expect("sem o guard o arquivo volta a ser gravável");
}

/// No Linux, o motor abre o handle conferido: trocar o arquivo pelo caminho não
/// muda o que o motor lê.
#[cfg(target_os = "linux")]
#[test]
fn motor_le_o_arquivo_conferido_mesmo_se_o_caminho_for_trocado() {
    let dir = tempfile::tempdir().unwrap();
    let arquivo = dir.path().join("ggml-teste.bin");
    std::fs::write(&arquivo, b"abc").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let guard = store.open_verified().expect("hash confere");
    let falso = dir.path().join("falso.bin");
    std::fs::write(&falso, b"xyz").unwrap();
    std::fs::rename(&falso, &arquivo).unwrap();
    assert_eq!(std::fs::read(guard.engine_path()).unwrap(), b"abc");
}

mod propriedades {
    use super::*;
    use proptest::prelude::*;
    use sha2::{Digest, Sha256};

    proptest! {
        #![proptest_config(ProptestConfig::with_cases(48))]

        /// Depois de uma verificação bem-sucedida do conteúdo `a`, a próxima abertura
        /// aceita o arquivo se e somente se o conteúdo ainda for `a`.
        #[test]
        fn cada_abertura_confere_o_conteudo_atual(
            a in prop::collection::vec(any::<u8>(), 0..64),
            b in prop::collection::vec(any::<u8>(), 0..64),
        ) {
            let dir = tempfile::tempdir().unwrap();
            let arquivo = dir.path().join("ggml-teste.bin");
            std::fs::write(&arquivo, &a).unwrap();
            let hash: String = Sha256::digest(&a).iter().map(|x| format!("{x:02x}")).collect();
            let spec = ModelSpec {
                sha256: Box::leak(hash.into_boxed_str()),
                ..spec_abc()
            };
            let store = ModelStore::new(dir.path(), spec);
            drop(store.open_verified().expect("conteúdo original confere"));
            std::fs::write(&arquivo, &b).unwrap();
            let r = store.open_verified();
            prop_assert_eq!(r.is_ok(), a == b);
            prop_assert_eq!(arquivo.exists(), a == b);
        }
    }
}
