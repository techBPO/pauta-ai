//! WER (taxa de erro por palavra) por distância de edição de Levenshtein entre palavras.

use crate::normalizar::palavras;

/// Contagem de erros do alinhamento de custo mínimo entre referência e hipótese.
#[derive(Debug, Clone, Copy, PartialEq, Eq, serde::Serialize)]
pub struct Erros {
    pub substituicoes: usize,
    pub delecoes: usize,
    pub insercoes: usize,
    /// Número de palavras da referência.
    pub referencia: usize,
}

impl Erros {
    /// `(S + D + I) / N`. Com referência vazia devolve 0 se a hipótese também for vazia, senão 1.
    pub fn wer(&self) -> f64 {
        let erros = self.substituicoes + self.delecoes + self.insercoes;
        if self.referencia == 0 {
            return if erros == 0 { 0.0 } else { 1.0 };
        }
        erros as f64 / self.referencia as f64
    }
}

/// Alinha duas sequências de palavras já normalizadas.
pub fn alinhar<S: AsRef<str>>(referencia: &[S], hipotese: &[S]) -> Erros {
    let n = referencia.len();
    let m = hipotese.len();
    // custo[i][j] = (distância, S, D, I) para ref[..i] x hip[..j]; empate prefere menos erros totais.
    let mut anterior: Vec<(usize, usize, usize, usize)> = (0..=m).map(|j| (j, 0, 0, j)).collect();
    for i in 1..=n {
        let mut atual = vec![(i, 0, i, 0); m + 1];
        for j in 1..=m {
            let igual = referencia[i - 1].as_ref() == hipotese[j - 1].as_ref();
            let (d, s, de, ins) = anterior[j - 1];
            let diag = if igual { (d, s, de, ins) } else { (d + 1, s + 1, de, ins) };
            let (d, s, de, ins) = anterior[j];
            let del = (d + 1, s, de + 1, ins);
            let (d, s, de, ins) = atual[j - 1];
            let insc = (d + 1, s, de, ins + 1);
            atual[j] = [diag, del, insc].into_iter().min_by_key(|c| c.0).expect("três candidatos");
        }
        anterior = atual;
    }
    let (_, substituicoes, delecoes, insercoes) = anterior[m];
    Erros { substituicoes, delecoes, insercoes, referencia: n }
}

/// Normaliza os dois textos com [`palavras`] e alinha.
pub fn calcular(referencia: &str, hipotese: &str) -> Erros {
    alinhar(&palavras(referencia), &palavras(hipotese))
}

#[cfg(test)]
mod testes {
    use super::*;

    fn ws(s: &str) -> Vec<&str> {
        s.split_whitespace().collect()
    }

    // Exemplos calculados à mão.
    #[test]
    fn identicos_tem_wer_zero() {
        let e = alinhar(&ws("o gato subiu"), &ws("o gato subiu"));
        assert_eq!((e.substituicoes, e.delecoes, e.insercoes, e.referencia), (0, 0, 0, 3));
        assert_eq!(e.wer(), 0.0);
    }

    #[test]
    fn uma_delecao() {
        // ref: o gato subiu no telhado (5); hip sem "no" -> D=1 -> 1/5 = 0,2
        let e = alinhar(&ws("o gato subiu no telhado"), &ws("o gato subiu telhado"));
        assert_eq!((e.substituicoes, e.delecoes, e.insercoes), (0, 1, 0));
        assert!((e.wer() - 0.2).abs() < 1e-12);
    }

    #[test]
    fn uma_insercao() {
        // hip com "azul" no fim -> I=1 -> 1/5 = 0,2
        let e = alinhar(&ws("o gato subiu no telhado"), &ws("o gato subiu no telhado azul"));
        assert_eq!((e.substituicoes, e.delecoes, e.insercoes), (0, 0, 1));
        assert!((e.wer() - 0.2).abs() < 1e-12);
    }

    #[test]
    fn empate_no_alinhamento_da_o_mesmo_wer() {
        // ref: o gato subiu no telhado; hip: o gato subiu telhado azul
        // D("no")+I("azul") ou S(no->telhado)+S(telhado->azul): 2 erros nos dois casos -> 0,4
        let e = alinhar(&ws("o gato subiu no telhado"), &ws("o gato subiu telhado azul"));
        assert_eq!(e.substituicoes + e.delecoes + e.insercoes, 2);
        assert!((e.wer() - 0.4).abs() < 1e-12);
    }

    #[test]
    fn substituicao_e_delecao() {
        // ref: a reunião começa às nove (5); hip: a reunião começou nove
        // "começa"->"começou" (S), "às" apagado (D) -> 2/5
        let e = alinhar(&ws("a reunião começa às nove"), &ws("a reunião começou nove"));
        assert_eq!((e.substituicoes, e.delecoes, e.insercoes), (1, 1, 0));
        assert!((e.wer() - 0.4).abs() < 1e-12);
    }

    #[test]
    fn hipotese_vazia_e_tudo_delecao() {
        let e = alinhar(&ws("um dois três"), &Vec::<&str>::new());
        assert_eq!((e.delecoes, e.wer()), (3, 1.0));
    }

    #[test]
    fn wer_pode_passar_de_um_com_insercoes() {
        // ref: sim (1); hip: sim sim sim -> 2 inserções -> 2,0
        let e = alinhar(&ws("sim"), &ws("sim sim sim"));
        assert_eq!(e.insercoes, 2);
        assert_eq!(e.wer(), 2.0);
    }

    #[test]
    fn calcular_normaliza_antes() {
        // "19" e "dezenove" ficam iguais; pontuação e caixa somem.
        let e = calcular("Eram 19 agentes.", "eram dezenove Agentes");
        assert_eq!(e.wer(), 0.0);
    }
}
