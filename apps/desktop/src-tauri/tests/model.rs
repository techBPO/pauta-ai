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
        store.verified_path(),
        Err(ModelError::NotInstalled)
    ));
}

#[test]
fn modelo_valido_passa_na_verificacao() {
    let dir = tempfile::tempdir().unwrap();
    std::fs::write(dir.path().join("ggml-teste.bin"), b"abc").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    let caminho = store.verified_path().expect("hash confere");
    assert_eq!(caminho, dir.path().join("ggml-teste.bin"));
    assert_eq!(store.status(), ModelStatus::Ready);
}

#[test]
fn modelo_corrompido_e_rejeitado_e_removido() {
    let dir = tempfile::tempdir().unwrap();
    let arquivo = dir.path().join("ggml-teste.bin");
    std::fs::write(&arquivo, b"abd").unwrap();
    let store = ModelStore::new(dir.path(), spec_abc());
    assert!(matches!(
        store.verified_path(),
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
