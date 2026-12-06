//! Deduplicação de janelas sobrepostas em segmentos finais (portada do spike S2,
//! `spikes/002-whisper-ptbr/src/dedup.rs`). Com o whisper-cli em `-ml 1 -sow`, cada
//! segmento é uma palavra: a deduplicação é por palavra.
//!
//! INV-01: os segmentos finais não se sobrepõem nem se duplicam.
//!
//! Regra, por janela `[ws, we)` com sobreposição `ov` (processadas em ordem):
//! 1. tempos do segmento são presos à janela (`ws ≤ início ≤ fim ≤ we`);
//! 2. exceto na primeira janela, segmento que começa antes de `ws + guarda` é tratado
//!    como cortado pela borda esquerda e descartado (a janela anterior o viu inteiro);
//! 3. exceto na última janela, segmento que termina a menos de `guarda` do fim da
//!    janela está cortado (o Whisper estica o último segmento até a borda). Se começa
//!    depois de `we − ov + guarda` (a próxima janela o vê inteiro, mesmo com o tremor
//!    dos tempos), é adiado (e a regra 2 da próxima
//!    janela não o descarta); senão a próxima janela não o vê inteiro, então ele vira
//!    final, mas com o fim puxado para `we − ov`, para não esconder (regra 5) o que a
//!    próxima janela ouvir na sobreposição;
//! 4. exceto na última janela, segmento não cortado cujo ponto médio está em
//!    `[we − ov/2, we)` é adiado: a próxima janela o vê inteiro, com mais contexto (e
//!    o resto da janela também é adiado);
//! 5. segmento cujo ponto médio está antes do fim do último final já foi coberto e é
//!    descartado (no segmento cortado, vale o início: coberto se começa mais de
//!    `guarda` antes do fim do último final);
//! 6. texto repetido só é deduplicado quando os tempos confirmam que é a mesma fala:
//!    segmento com o mesmo texto do último final e início a até `tolerancia` do início
//!    dele é a mesma fala vista de novo e é descartado; se as primeiras palavras (2 ou
//!    mais) repetem o fim do último final **e** o segmento começa mais de `tolerancia`
//!    antes do fim dele (as palavras se sobrepõem no tempo), elas saem. Frase igual em
//!    momentos distintos é fala legítima e fica. Diferença em relação ao S2: o
//!    descarte por mesmo texto só vale para um final de janela anterior ainda não
//!    reencontrado nesta janela (sem isso, "pode, pode" falado rápido perdia uma
//!    palavra; achado pelo property test do transcritor incremental);
//! 7. o início é puxado para `max(início, fim do último final)` e o fim para
//!    `max(fim, início)`. Esse passo garante, para qualquer entrada, que os finais
//!    ficam em ordem e sem sobreposição.

use super::Segment;

/// Janela de áudio, intervalo semiaberto `[start_ms, end_ms)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Window {
    pub start_ms: i64,
    pub end_ms: i64,
}

/// Corta `[0, total_ms)` em janelas de `janela_ms` que se sobrepõem em `sobreposicao_ms`.
/// O passo é `janela_ms - sobreposicao_ms`; a última janela termina em `total_ms` e pode ser menor.
///
/// # Panics
/// Se `sobreposicao_ms >= janela_ms` ou algum valor for negativo.
pub fn plan_windows(total_ms: i64, janela_ms: i64, sobreposicao_ms: i64) -> Vec<Window> {
    assert!(total_ms >= 0 && sobreposicao_ms >= 0 && janela_ms > sobreposicao_ms);
    let passo = janela_ms - sobreposicao_ms;
    let mut janelas = Vec::new();
    let mut start = 0;
    loop {
        let end = (start + janela_ms).min(total_ms);
        janelas.push(Window {
            start_ms: start,
            end_ms: end,
        });
        if end >= total_ms {
            return janelas;
        }
        start += passo;
    }
}

/// Acumula as saídas das janelas, em ordem, e mantém a lista de segmentos finais.
#[derive(Debug)]
pub struct Deduplicator {
    sobreposicao_ms: i64,
    guarda_borda_ms: i64,
    janelas_vistas: usize,
    tolerancia_ms: i64,
    /// Início do último final antes de ser puxado para depois do anterior (regra 7).
    ultimo_inicio_bruto: i64,
    /// Início de um segmento cortado que foi adiado para a próxima janela (regra 3).
    adiado_desde: Option<i64>,
    /// Janela (1, 2, ...) em que o último final entrou.
    janela_do_ultimo: usize,
    /// O último final já foi reencontrado (coberto ou deduplicado) na janela atual.
    ultimo_reobservado: bool,
    finais: Vec<Segment>,
}

/// Tolerância padrão de tempo para casar a mesma fala vista em duas janelas.
pub const TOLERANCIA_PADRAO_MS: i64 = 300;

/// Mínimo de palavras repetidas na emenda para remover (uma só pode ser fala legítima).
const MIN_PALAVRAS_EMENDA: usize = 2;

impl Deduplicator {
    /// `sobreposicao_ms` deve ser a mesma usada no plano de janelas.
    /// `guarda_borda_ms`: segmentos que começam a menos disso do início de uma janela
    /// (exceto a primeira) são tratados como cortados pela borda e descartados; os que
    /// terminam a menos disso do fim de uma janela (exceto a última) são adiados.
    pub fn new(sobreposicao_ms: i64, guarda_borda_ms: i64) -> Self {
        Self {
            sobreposicao_ms,
            guarda_borda_ms,
            janelas_vistas: 0,
            tolerancia_ms: TOLERANCIA_PADRAO_MS,
            ultimo_inicio_bruto: i64::MIN,
            adiado_desde: None,
            janela_do_ultimo: 0,
            ultimo_reobservado: false,
            finais: Vec::new(),
        }
    }

    /// Tolerância de tempo para considerar que duas ocorrências do mesmo texto são a
    /// mesma fala (padrão: [`TOLERANCIA_PADRAO_MS`]).
    pub fn with_tolerance(mut self, tolerancia_ms: i64) -> Self {
        self.tolerancia_ms = tolerancia_ms;
        self
    }

    /// Recebe os segmentos de uma janela (tempos absolutos) e devolve quantos viraram finais.
    pub fn add_window(&mut self, janela: Window, segmentos: &[Segment], ultima: bool) -> usize {
        let primeira = self.janelas_vistas == 0;
        self.janelas_vistas += 1;
        self.ultimo_reobservado = false;
        let (ws, we) = (janela.start_ms, janela.end_ms.max(janela.start_ms));
        let corte = if ultima {
            i64::MAX
        } else {
            we - self.sobreposicao_ms / 2
        };
        let borda = match (primeira, self.adiado_desde.take()) {
            (true, _) => i64::MIN,
            // Um segmento adiado que começa perto do início desta janela não é fragmento.
            (false, Some(p)) => ws
                .saturating_add(self.guarda_borda_ms)
                .min(p - self.guarda_borda_ms),
            (false, None) => ws.saturating_add(self.guarda_borda_ms),
        };

        let mut ordenados: Vec<(i64, i64, &str)> = segmentos
            .iter()
            .map(|s| {
                let a = s.start_ms.clamp(ws, we);
                (a, s.end_ms.clamp(a, we), s.text.as_str())
            })
            .collect();
        ordenados.sort_by_key(|&(a, b, _)| (a, b));

        let antes = self.finais.len();
        for (a, b, texto) in ordenados {
            if a < borda {
                continue;
            }
            // Regra 4 antes da 3: o fim de um segmento cortado não é confiável, então o
            // ponto médio dele também não.
            let cortado = !ultima && b >= we.saturating_sub(self.guarda_borda_ms);
            let proxima = we - self.sobreposicao_ms;
            if cortado && a >= proxima.saturating_add(self.guarda_borda_ms) {
                self.adiado_desde = Some(a);
                break;
            }
            let meio = a + (b - a) / 2;
            if !cortado && meio >= corte {
                break;
            }
            let b = if cortado { b.min(proxima).max(a) } else { b };
            let meio = a + (b - a) / 2;
            let ultimo_fim = self.finais.last().map_or(i64::MIN, |s| s.end_ms);
            // Num segmento cortado o fim (e o ponto médio) não vale; usa o início.
            let coberto = if cortado {
                a < ultimo_fim.saturating_sub(self.guarda_borda_ms)
            } else {
                meio < ultimo_fim
            };
            if coberto {
                self.ultimo_reobservado = true;
                continue;
            }
            // Texto só é deduplicado quando os tempos confirmam que é a mesma fala. Só
            // vale entre janelas (a mesma janela não devolve a mesma fala duas vezes) e
            // uma vez por final: depois que o final foi reencontrado nesta janela, a
            // repetição seguinte é fala legítima ("pode, pode").
            let tol = self.tolerancia_ms;
            if let Some(anterior) = self.finais.last()
                && self.janela_do_ultimo < self.janelas_vistas
                && !self.ultimo_reobservado
                && (a - self.ultimo_inicio_bruto).abs() <= tol
                && mesmas_palavras(&anterior.text, texto)
            {
                self.ultimo_reobservado = true;
                continue;
            }
            let texto = match self.finais.last() {
                // Emenda só se o novo segmento começa antes de o anterior terminar.
                Some(anterior) if a.saturating_add(tol) < anterior.end_ms => {
                    remover_emenda(&anterior.text, texto)
                }
                _ => texto.trim().to_string(),
            };
            if texto.is_empty() {
                continue;
            }
            let inicio = a.max(ultimo_fim);
            self.ultimo_inicio_bruto = a;
            self.janela_do_ultimo = self.janelas_vistas;
            self.ultimo_reobservado = false;
            self.finais.push(Segment {
                start_ms: inicio,
                end_ms: b.max(inicio),
                text: texto,
            });
        }
        self.finais.len() - antes
    }

    pub fn finals(&self) -> &[Segment] {
        &self.finais
    }
}

/// Chave de comparação de uma palavra: minúsculas, só letras e dígitos.
fn chave(palavra: &str) -> String {
    palavra
        .chars()
        .filter(|c| c.is_alphanumeric())
        .flat_map(char::to_lowercase)
        .collect()
}

/// Mesmo texto, comparando palavra a palavra pela [`chave`].
fn mesmas_palavras(a: &str, b: &str) -> bool {
    a.split_whitespace()
        .map(chave)
        .eq(b.split_whitespace().map(chave))
}

/// Remove do começo de `novo` o maior prefixo (≥ 2 palavras) que repete o fim de `anterior`.
fn remover_emenda(anterior: &str, novo: &str) -> String {
    let ant: Vec<String> = anterior.split_whitespace().map(chave).collect();
    let nov_orig: Vec<&str> = novo.split_whitespace().collect();
    let nov: Vec<String> = nov_orig.iter().map(|p| chave(p)).collect();
    let max_k = ant.len().min(nov.len());
    let k = (MIN_PALAVRAS_EMENDA..=max_k)
        .rev()
        .find(|&k| ant[ant.len() - k..] == nov[..k] && nov[..k].iter().all(|p| !p.is_empty()))
        .unwrap_or(0);
    nov_orig[k..].join(" ")
}
