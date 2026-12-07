//! Núcleo do Pauta desktop (Spec 002, Fatia 2).
//!
//! Tudo o que não depende do Windows (máquina de estados, logs seguros, linha do
//! tempo da captura, deduplicação, VAD, modelo Whisper, SQLite e a sessão de
//! gravação) compila e é testado em qualquer sistema. O WASAPI e o runtime do Tauri
//! ficam atrás de `cfg(windows)`.

pub mod ai;
pub mod capture;
pub mod logging;
pub mod secrets;
pub mod session;
pub mod state;
pub mod storage;
pub mod stt;
pub mod sync;

#[cfg(windows)]
pub mod commands;

/// Sobe o app desktop (janela principal, pill e comandos IPC).
#[cfg(windows)]
pub fn run() {
    commands::run();
}
