//! Deduplicação de janelas sobrepostas em segmentos finais.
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
//! 6. segmento com o mesmo texto do último final e início a menos de `ov` do início
//!    dele é a mesma fala vista de novo e é descartado; senão, se as primeiras
//!    palavras (2 ou mais) repetem o fim do último final, elas saem;
//! 7. o início é puxado para `max(início, fim do último final)` e o fim para
//!    `max(fim, início)`. Esse passo garante, para qualquer entrada, que os finais
//!    ficam em ordem e sem sobreposição.

use crate::Segmento;
use crate::janelas::Janela;

/// Acumula as saídas das janelas, em ordem, e mantém a lista de segmentos finais.
#[derive(Debug)]
pub struct Deduplicador {
    sobreposicao_ms: i64,
    guarda_borda_ms: i64,
    janelas_vistas: usize,
    /// Início de um segmento cortado que foi adiado para a próxima janela (regra 3).
    adiado_desde: Option<i64>,
    finais: Vec<Segmento>,
}

/// Mínimo de palavras repetidas na emenda para remover (uma só pode ser fala legítima).
const MIN_PALAVRAS_EMENDA: usize = 2;

impl Deduplicador {
    /// `sobreposicao_ms` deve ser a mesma usada no plano de janelas.
    /// `guarda_borda_ms`: segmentos que começam a menos disso do início de uma janela
    /// (exceto a primeira) são tratados como cortados pela borda e descartados; os que
    /// terminam a menos disso do fim de uma janela (exceto a última) são adiados.
    pub fn new(sobreposicao_ms: i64, guarda_borda_ms: i64) -> Self {
        Self { sobreposicao_ms, guarda_borda_ms, janelas_vistas: 0, adiado_desde: None, finais: Vec::new() }
    }

    /// Recebe os segmentos de uma janela (tempos absolutos) e devolve quantos viraram finais.
    pub fn adicionar_janela(&mut self, janela: Janela, segmentos: &[Segmento], ultima: bool) -> usize {
        let primeira = self.janelas_vistas == 0;
        self.janelas_vistas += 1;
        let (ws, we) = (janela.inicio_ms, janela.fim_ms.max(janela.inicio_ms));
        let corte = if ultima { i64::MAX } else { we - self.sobreposicao_ms / 2 };
        let borda = match (primeira, self.adiado_desde.take()) {
            (true, _) => i64::MIN,
            // Um segmento adiado que começa perto do início desta janela não é fragmento.
            (false, Some(p)) => ws.saturating_add(self.guarda_borda_ms).min(p - self.guarda_borda_ms),
            (false, None) => ws.saturating_add(self.guarda_borda_ms),
        };

        let mut ordenados: Vec<(i64, i64, &str)> = segmentos
            .iter()
            .map(|s| {
                let a = s.inicio_ms.clamp(ws, we);
                (a, s.fim_ms.clamp(a, we), s.texto.as_str())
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
            let ultimo_fim = self.finais.last().map_or(i64::MIN, |s| s.fim_ms);
            // Num segmento cortado o fim (e o ponto médio) não vale; usa o início.
            let coberto =
                if cortado { a < ultimo_fim.saturating_sub(self.guarda_borda_ms) } else { meio < ultimo_fim };
            if coberto {
                continue;
            }
            if let Some(anterior) = self.finais.last()
                && (a - anterior.inicio_ms).abs() < self.sobreposicao_ms
                && mesmas_palavras(&anterior.texto, texto)
            {
                continue;
            }
            let texto = match self.finais.last() {
                Some(anterior) => remover_emenda(&anterior.texto, texto),
                None => texto.trim().to_string(),
            };
            if texto.is_empty() {
                continue;
            }
            let inicio = a.max(ultimo_fim);
            self.finais.push(Segmento { inicio_ms: inicio, fim_ms: b.max(inicio), texto });
        }
        self.finais.len() - antes
    }

    pub fn finais(&self) -> &[Segmento] {
        &self.finais
    }
}

/// Chave de comparação de uma palavra: minúsculas, só letras e dígitos.
fn chave(palavra: &str) -> String {
    palavra.chars().filter(|c| c.is_alphanumeric()).flat_map(char::to_lowercase).collect()
}

/// Mesmo texto, comparando palavra a palavra pela [`chave`].
fn mesmas_palavras(a: &str, b: &str) -> bool {
    a.split_whitespace().map(chave).eq(b.split_whitespace().map(chave))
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
