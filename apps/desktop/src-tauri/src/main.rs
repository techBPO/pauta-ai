// Sem console extra no Windows em release.
#![cfg_attr(not(debug_assertions), windows_subsystem = "windows")]

#[cfg(windows)]
fn main() {
    pauta_desktop::run();
}

#[cfg(not(windows))]
fn main() {
    eprintln!(
        "O Pauta desktop roda só no Windows; neste sistema só o núcleo é compilado e testado."
    );
    std::process::exit(1);
}
