//! O `tauri-build` só roda quando o alvo é Windows: no Linux do CI não há
//! `webkit2gtk`, e só o núcleo (captura pura, STT, SQLite, logs) é compilado e testado.

fn main() {
    #[cfg(windows)]
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        tauri_build::build();
    }
}
