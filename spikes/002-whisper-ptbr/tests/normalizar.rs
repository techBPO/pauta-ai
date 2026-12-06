//! Property tests da normalização pt-BR usada no WER, pela interface pública.
//!
//! Generalizam duas correções de bug:
//! - o artigo "uma" virava "um" em qualquer posição (inflava o acerto);
//! - números com milhar e decimal juntos ("1.234,56") eram lidos errado.

use proptest::prelude::*;
use whisper_ptbr::normalizar::palavras;

/// Palavras que fazem parte de um cardinal por extenso (inclusive formas femininas e
/// variantes que a normalização unifica). Um substantivo gerado não pode ser uma delas.
const NUMERAIS: &[&str] = &[
    "zero",
    "um",
    "uma",
    "dois",
    "duas",
    "três",
    "quatro",
    "cinco",
    "seis",
    "sete",
    "oito",
    "nove",
    "dez",
    "onze",
    "doze",
    "treze",
    "catorze",
    "quatorze",
    "quinze",
    "dezesseis",
    "dezessete",
    "dezoito",
    "dezenove",
    "vinte",
    "trinta",
    "quarenta",
    "cinquenta",
    "sessenta",
    "setenta",
    "oitenta",
    "noventa",
    "cem",
    "cento",
    "duzentos",
    "duzentas",
    "trezentos",
    "trezentas",
    "quatrocentos",
    "quatrocentas",
    "quinhentos",
    "quinhentas",
    "seiscentos",
    "seiscentas",
    "setecentos",
    "setecentas",
    "oitocentos",
    "oitocentas",
    "novecentos",
    "novecentas",
    "mil",
    "milhão",
    "milhões",
    "bilhão",
    "bilhões",
    "vírgula",
    "e",
];

fn substantivo() -> impl Strategy<Value = String> {
    "[a-zçãâéêíóõú]{2,12}".prop_filter("não pode ser numeral", |p| !NUMERAIS.contains(&p.as_str()))
}

/// Inteiro com pontos de milhar no estilo pt-BR: 1234567 -> "1.234.567".
fn com_milhar(n: u64) -> String {
    let digitos = n.to_string();
    let mut saida = String::new();
    for (i, c) in digitos.chars().enumerate() {
        if i > 0 && (digitos.len() - i).is_multiple_of(3) {
            saida.push('.');
        }
        saida.push(c);
    }
    saida
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 2_000, ..ProptestConfig::default() })]

    /// "uma" seguido de palavra não numérica é artigo e fica "uma", inclusive antes de
    /// "vírgula" quando não vem número depois ("uma vírgula na frase").
    #[test]
    fn artigo_uma_e_preservado(
        antes in substantivo(),
        nome in substantivo(),
        depois in substantivo(),
        com_virgula in any::<bool>(),
    ) {
        let meio = if com_virgula { format!("uma vírgula {nome}") } else { format!("uma {nome}") };
        let frase = format!("{antes} {meio} {depois}");
        let mut esperado = vec![antes.clone(), "uma".to_string()];
        if com_virgula {
            esperado.push("vírgula".into());
        }
        esperado.push(nome.clone());
        esperado.push(depois.clone());
        prop_assert_eq!(palavras(&frase), esperado);
    }

    /// Número pt-BR com milhar e decimal ("1.234,56") tem a mesma forma por extenso que o
    /// mesmo número sem o separador de milhar ("1234,56").
    #[test]
    fn milhar_com_decimal_e_o_mesmo_numero(inteiro in 1_000u64..1_000_000_000_000, fracao in 0u32..100) {
        let com = format!("{},{fracao:02}", com_milhar(inteiro));
        let sem = format!("{inteiro},{fracao:02}");
        prop_assert_eq!(palavras(&com), palavras(&sem), "{} x {}", com, sem);
    }

    /// Milhar sem decimal também equivale ao número sem separador.
    #[test]
    fn milhar_sem_decimal_e_o_mesmo_numero(inteiro in 1_000u64..1_000_000_000_000) {
        prop_assert_eq!(palavras(&com_milhar(inteiro)), palavras(&inteiro.to_string()));
    }
}
