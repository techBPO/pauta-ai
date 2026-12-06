//! Confere os finais emitidos contra uma referência de trechos (palavras sintéticas ou falas do
//! diálogo): trechos perdidos, trechos com mais de uma palavra casada (duplicata, no sintético) e
//! acerto da diarização (mapeando cada rótulo de referência para o falante mais frequente).

use std::collections::{BTreeMap, HashMap};

use serde::Serialize;

use crate::audio::Trecho;
use crate::reconexao::Segmento;

/// Folga (ms) para casar uma palavra com um trecho pelo ponto médio.
pub const FOLGA_MS: i64 = 30;

#[derive(Clone, Debug, Default, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Conferencia {
    pub trechos: usize,
    pub com_uma_palavra: usize,
    pub sem_palavra: usize,
    pub com_mais_de_uma: usize,
    /// Palavras emitidas que não caem em nenhum trecho.
    pub palavras_fora: usize,
    /// Acerto da diarização (0–1) quando há `speaker`; `None` sem diarização.
    pub acerto_diarizacao: Option<f64>,
    pub mapa_falantes: BTreeMap<String, u32>,
}

/// `ignorar_canal`: casa por tempo só (útil quando o estéreo foi mixado para mono e todos os
/// resultados vêm no canal 0).
pub fn conferir(finais: &[Segmento], trechos: &[Trecho], ignorar_canal: bool) -> Conferencia {
    let mut casadas = vec![0usize; trechos.len()];
    let mut falantes: Vec<HashMap<u32, usize>> = vec![HashMap::new(); trechos.len()];
    let mut fora = 0;
    for s in finais.iter().filter(|s| s.final_) {
        for p in &s.palavras {
            let meio2 = p.start_ms + p.end_ms;
            let achado = trechos.iter().position(|t| {
                (ignorar_canal || t.canal == s.canal)
                    && meio2 >= 2 * (t.start_ms - FOLGA_MS)
                    && meio2 <= 2 * (t.end_ms + FOLGA_MS)
            });
            match achado {
                Some(i) => {
                    casadas[i] += 1;
                    if let Some(f) = p.falante {
                        *falantes[i].entry(f).or_default() += 1;
                    }
                }
                None => fora += 1,
            }
        }
    }
    let mut c = Conferencia {
        trechos: trechos.len(),
        com_uma_palavra: casadas.iter().filter(|&&n| n == 1).count(),
        sem_palavra: casadas.iter().filter(|&&n| n == 0).count(),
        com_mais_de_uma: casadas.iter().filter(|&&n| n > 1).count(),
        palavras_fora: fora,
        ..Default::default()
    };

    // diarização: rótulo de referência = prefixo antes de ':' ou o rótulo inteiro
    let mut por_rotulo: BTreeMap<String, HashMap<u32, usize>> = BTreeMap::new();
    for (t, f) in trechos.iter().zip(&falantes) {
        let entrada = por_rotulo.entry(rotulo_falante(&t.rotulo)).or_default();
        for (&k, &n) in f {
            *entrada.entry(k).or_default() += n;
        }
    }
    let total: usize = por_rotulo.values().flat_map(|m| m.values()).sum();
    if total > 0 {
        let mut certas = 0;
        for (rotulo, m) in &por_rotulo {
            if let Some((&f, &n)) = m.iter().max_by_key(|(_, n)| **n) {
                c.mapa_falantes.insert(rotulo.clone(), f);
                certas += n;
            }
        }
        c.acerto_diarizacao = Some(certas as f64 / total as f64);
    }
    c
}

fn rotulo_falante(r: &str) -> String {
    r.split(':').next().unwrap_or(r).to_string()
}
