//! Transcrição incremental de um stream (R2.3, R2.5).
//!
//! O áudio chega em blocos contíguos; o transcritor fecha janelas de até 30 s com 5 s
//! de sobreposição (configuração recomendada pelo S2), cortando antes no primeiro
//! silêncio longo depois do mínimo de 10 s (VAD). Cada janela vai ao motor, os tempos
//! viram absolutos, passam pela deduplicação por palavra (INV-01) e as palavras
//! finais são agrupadas em frases. O mesmo transcritor serve ao modo "processar ao
//! encerrar": o áudio é empurrado de uma vez no fim.

use super::dedup::{Deduplicator, Window};
use super::vad::Vad;
use super::{Segment, SttEngine, SttError, TranscriptSegment};
use crate::capture::AudioSource;

const SAMPLES_PER_MS: u64 = 16;

#[derive(Clone, Copy, Debug)]
pub struct WindowConfig {
    pub max_window_ms: u64,
    pub min_window_ms: u64,
    pub overlap_ms: u64,
    /// Guarda de borda da deduplicação.
    pub guard_ms: i64,
    /// Tolerância para casar a mesma fala vista em duas janelas.
    pub tolerance_ms: i64,
    /// Silêncio mínimo para cortar a janela antes do máximo.
    pub min_silence_ms: u64,
    /// Pausa entre palavras que separa duas frases.
    pub phrase_pause_ms: i64,
}

impl Default for WindowConfig {
    fn default() -> Self {
        Self {
            max_window_ms: 30_000,
            min_window_ms: 10_000,
            overlap_ms: 5_000,
            guard_ms: 300,
            tolerance_ms: 300,
            min_silence_ms: 600,
            phrase_pause_ms: 800,
        }
    }
}

/// Agrupa palavras (em ordem e sem sobreposição) em frases: quebra numa pausa maior
/// que `max_pause_ms` ou depois de pontuação final. Preserva a ordem, os tempos e
/// todas as palavras.
pub fn group_words(words: &[Segment], max_pause_ms: i64) -> Vec<Segment> {
    let mut out: Vec<Segment> = Vec::new();
    let mut open = false;
    for w in words {
        let text = w.text.trim();
        if text.is_empty() {
            continue;
        }
        match out.last_mut() {
            Some(cur) if open && w.start_ms - cur.end_ms <= max_pause_ms => {
                cur.text.push(' ');
                cur.text.push_str(text);
                cur.end_ms = cur.end_ms.max(w.end_ms);
            }
            _ => out.push(Segment {
                start_ms: w.start_ms,
                end_ms: w.end_ms,
                text: text.to_string(),
            }),
        }
        open = !text.ends_with(['.', '?', '!']);
    }
    out
}

pub struct LiveTranscriber {
    source: AudioSource,
    cfg: WindowConfig,
    vad: Vad,
    dedup: Deduplicator,
    /// Áudio a partir de `buf_start` (amostras a 16 kHz).
    buf: Vec<f32>,
    buf_start: u64,
    window_start: u64,
    total: u64,
    emitted: usize,
    done: bool,
}

impl LiveTranscriber {
    pub fn new(source: AudioSource, cfg: WindowConfig) -> Self {
        let dedup =
            Deduplicator::new(cfg.overlap_ms as i64, cfg.guard_ms).with_tolerance(cfg.tolerance_ms);
        Self {
            source,
            cfg,
            vad: Vad::default(),
            dedup,
            buf: Vec::new(),
            buf_start: 0,
            window_start: 0,
            total: 0,
            emitted: 0,
            done: false,
        }
    }

    pub fn source(&self) -> AudioSource {
        self.source
    }

    /// Acrescenta áudio na posição `start_sample`. Buraco vira silêncio; trecho já
    /// recebido é ignorado.
    pub fn push(&mut self, start_sample: u64, samples: &[f32]) {
        if start_sample > self.total {
            self.buf
                .resize(self.buf.len() + (start_sample - self.total) as usize, 0.0);
            self.total = start_sample;
        }
        let skip = (self.total - start_sample) as usize;
        if skip < samples.len() {
            self.buf.extend_from_slice(&samples[skip..]);
            self.total += (samples.len() - skip) as u64;
        }
    }

    fn slice(&self, from: u64, to: u64) -> &[f32] {
        &self.buf[(from - self.buf_start) as usize..(to - self.buf_start) as usize]
    }

    /// Próxima janela pronta `(início, fim)`, se houver.
    fn next_window(&self) -> Option<(u64, u64)> {
        if self.done {
            return None;
        }
        let ws = self.window_start;
        let avail = self.total - ws;
        let max = self.cfg.max_window_ms * SAMPLES_PER_MS;
        let min = self.cfg.min_window_ms * SAMPLES_PER_MS;
        let min_silence = (self.cfg.min_silence_ms * SAMPLES_PER_MS) as usize;
        if avail >= max {
            let cut = self
                .vad
                .best_cut(self.slice(ws, ws + max), min as usize, min_silence);
            return Some((ws, ws + cut.map_or(max, |c| c as u64)));
        }
        if avail >= min {
            let cut = self
                .vad
                .best_cut(self.slice(ws, self.total), min as usize, min_silence)?;
            return Some((ws, ws + cut as u64));
        }
        None
    }

    fn run_window(
        &mut self,
        ws: u64,
        we: u64,
        last: bool,
        engine: &mut dyn SttEngine,
    ) -> Result<Vec<TranscriptSegment>, SttError> {
        let audio = self.slice(ws, we);
        let offset_ms = (ws / SAMPLES_PER_MS) as i64;
        let words = if self.vad.has_speech(audio) {
            engine
                .transcribe(audio)?
                .into_iter()
                .map(|s| Segment {
                    start_ms: s.start_ms + offset_ms,
                    end_ms: s.end_ms + offset_ms,
                    text: s.text,
                })
                .collect()
        } else {
            Vec::new()
        };
        let window = Window {
            start_ms: offset_ms,
            end_ms: (we / SAMPLES_PER_MS) as i64,
        };
        self.dedup.add_window(window, &words, last);
        let new_finals = &self.dedup.finals()[self.emitted..];
        self.emitted = self.dedup.finals().len();
        let phrases = group_words(new_finals, self.cfg.phrase_pause_ms);
        if last {
            self.done = true;
            self.buf.clear();
            self.buf_start = self.total;
        } else {
            let overlap = self.cfg.overlap_ms * SAMPLES_PER_MS;
            self.window_start = we.saturating_sub(overlap).max(ws + 1);
            let drop = (self.window_start - self.buf_start) as usize;
            self.buf.drain(..drop);
            self.buf_start = self.window_start;
        }
        Ok(phrases
            .into_iter()
            .map(|p| TranscriptSegment {
                id: uuid::Uuid::now_v7().to_string(),
                start_ms: p.start_ms.max(0) as u64,
                end_ms: p.end_ms.max(p.start_ms).max(0) as u64,
                text: p.text,
                source: self.source,
                is_final: true,
                speaker_id: None,
            })
            .collect())
    }

    /// Processa todas as janelas já prontas.
    pub fn poll(&mut self, engine: &mut dyn SttEngine) -> Result<Vec<TranscriptSegment>, SttError> {
        let mut out = Vec::new();
        while let Some((ws, we)) = self.next_window() {
            out.extend(self.run_window(ws, we, false, engine)?);
        }
        Ok(out)
    }

    /// Fim do áudio: processa o que falta, com a última janela sem adiamento.
    pub fn finish(
        &mut self,
        engine: &mut dyn SttEngine,
    ) -> Result<Vec<TranscriptSegment>, SttError> {
        let mut out = self.poll(engine)?;
        if !self.done && self.total > self.window_start {
            let (ws, we) = (self.window_start, self.total);
            out.extend(self.run_window(ws, we, true, engine)?);
        }
        self.done = true;
        Ok(out)
    }
}
