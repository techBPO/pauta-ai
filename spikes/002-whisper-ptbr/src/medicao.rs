//! Amostragem de RAM e CPU de um processo filho com `sysinfo`, e de VRAM via `nvidia-smi`.
//!
//! - RAM pico: maior `memory()` (working set no Windows) visto nas amostras, a cada 100 ms.
//! - CPU média: tempo de CPU acumulado do processo (`accumulated_cpu_time()`, usuário +
//!   kernel, lido na última amostra antes de ele sair) ÷ tempo de parede. Dá a média em
//!   núcleos lógicos; dividida pelo número de núcleos lógicos vira fração da máquina.
//!   Pode subestimar em até um intervalo de amostragem (100 ms) de CPU no fim.
//! - VRAM: maior `memory.used` da GPU 0 durante a execução, menos o valor medido antes
//!   (inclui outros processos; é uma aproximação).

use std::io::Read;
use std::process::{Command, ExitStatus, Stdio};
use std::sync::Arc;
use std::sync::atomic::{AtomicBool, Ordering};
use std::thread;
use std::time::{Duration, Instant};

use anyhow::{Context, Result};
use sysinfo::{Pid, ProcessRefreshKind, ProcessesToUpdate, System};

const INTERVALO: Duration = Duration::from_millis(100);

#[derive(Debug, Clone, Default, serde::Serialize)]
pub struct Amostragem {
    pub parede_ms: f64,
    pub ram_pico_mb: f64,
    /// Média em núcleos lógicos (ex.: 5,2 = cinco núcleos e pouco ocupados).
    pub cpu_media_nucleos: f64,
    /// Média como fração da máquina inteira, em %.
    pub cpu_media_pct_maquina: f64,
    pub cpu_total_ms: u64,
    pub amostras: usize,
    pub vram_pico_mb: Option<f64>,
}

/// Roda o comando capturando stdout/stderr e amostrando o processo até ele terminar.
pub fn executar_medindo(mut cmd: Command, medir_gpu: bool) -> Result<(ExitStatus, String, Amostragem)> {
    let vram_base = if medir_gpu { vram_usada_mb() } else { None };
    let parar_gpu = Arc::new(AtomicBool::new(false));
    let gpu_thread = medir_gpu.then(|| {
        let parar = parar_gpu.clone();
        thread::spawn(move || {
            let mut pico: Option<f64> = None;
            while !parar.load(Ordering::Relaxed) {
                if let Some(v) = vram_usada_mb() {
                    pico = Some(pico.map_or(v, |p: f64| p.max(v)));
                }
                thread::sleep(Duration::from_millis(250));
            }
            pico
        })
    });

    let inicio = Instant::now();
    let mut filho = cmd
        .stdout(Stdio::piped())
        .stderr(Stdio::piped())
        .spawn()
        .context("não consegui iniciar o processo")?;
    let pid = Pid::from_u32(filho.id());
    // Lê as saídas em threads para o processo não travar com o pipe cheio.
    let mut so = filho.stdout.take().expect("stdout");
    let mut se = filho.stderr.take().expect("stderr");
    let t_out = thread::spawn(move || {
        let mut s = String::new();
        let _ = so.read_to_string(&mut s);
        s
    });
    let t_err = thread::spawn(move || {
        let mut v = Vec::new();
        let _ = se.read_to_end(&mut v);
        String::from_utf8_lossy(&v).into_owned()
    });

    let mut sys = System::new().map_err(|e| anyhow::anyhow!("sysinfo: {e:?}"))?;
    let nucleos = thread::available_parallelism().map(|n| n.get()).unwrap_or(1) as f64;
    let (mut ram_pico, mut cpu_ms, mut n) = (0u64, 0u64, 0usize);
    let atualizar = ProcessRefreshKind::nothing().with_memory().with_cpu();
    let status = loop {
        if let Some(st) = filho.try_wait()? {
            break st;
        }
        sys.refresh_processes_specifics(ProcessesToUpdate::Some(&[pid]), true, atualizar);
        if let Some(p) = sys.process(pid) {
            ram_pico = ram_pico.max(p.memory());
            cpu_ms = cpu_ms.max(p.accumulated_cpu_time());
            n += 1;
        }
        thread::sleep(INTERVALO);
    };
    let parede_ms = inicio.elapsed().as_secs_f64() * 1000.0;
    let _ = t_out.join();
    let stderr = t_err.join().unwrap_or_default();
    parar_gpu.store(true, Ordering::Relaxed);
    let vram_pico = gpu_thread.and_then(|t| t.join().ok().flatten());

    let cpu_media_nucleos = cpu_ms as f64 / parede_ms.max(1.0);
    Ok((
        status,
        stderr,
        Amostragem {
            parede_ms,
            ram_pico_mb: ram_pico as f64 / (1024.0 * 1024.0),
            cpu_media_nucleos,
            cpu_media_pct_maquina: cpu_media_nucleos / nucleos * 100.0,
            cpu_total_ms: cpu_ms,
            amostras: n,
            vram_pico_mb: match (vram_pico, vram_base) {
                (Some(p), Some(b)) => Some((p - b).max(0.0)),
                _ => None,
            },
        },
    ))
}

fn vram_usada_mb() -> Option<f64> {
    let out = Command::new("nvidia-smi")
        .args(["--query-gpu=memory.used", "--format=csv,noheader,nounits", "-i", "0"])
        .output()
        .ok()?;
    String::from_utf8_lossy(&out.stdout).trim().parse().ok()
}
