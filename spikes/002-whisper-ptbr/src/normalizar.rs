//! Normalização de texto em pt-BR para o WER.
//!
//! Regras, aplicadas igualmente à referência e à hipótese:
//! 1. minúsculas; acentos são mantidos (errar o acento conta como erro);
//! 2. pontuação vira separador; hífen separa palavras ("quinta-feira" -> "quinta feira");
//! 3. números em algarismos viram cardinais por extenso ("19" -> "dezenove",
//!    "1.500" -> "mil e quinhentos", "2,5" -> "dois vírgula cinco", "80%" -> "oitenta por cento");
//! 4. o gênero dos numerais é unificado no masculino ("uma" -> "um", "duas" -> "dois",
//!    "duzentas" -> "duzentos") e "quatorze" vira "catorze", para que "2 reuniões" e
//!    "duas reuniões" não contem como erro. Efeito colateral: o artigo "uma" também vira "um".

/// Texto normalizado como sequência de palavras.
pub fn palavras(texto: &str) -> Vec<String> {
    let minusculo = texto.to_lowercase();
    let chars: Vec<char> = minusculo.chars().collect();
    let mut saida = Vec::new();
    let mut i = 0;
    while i < chars.len() {
        let c = chars[i];
        if c.is_ascii_digit() {
            // Número: dígitos com separadores '.' ou ',' entre dígitos.
            let inicio = i;
            while i < chars.len()
                && (chars[i].is_ascii_digit()
                    || ((chars[i] == '.' || chars[i] == ',')
                        && i + 1 < chars.len()
                        && chars[i + 1].is_ascii_digit()))
            {
                i += 1;
            }
            let token: String = chars[inicio..i].iter().collect();
            saida.extend(numero_em_palavras(&token));
            if i < chars.len() && chars[i] == '%' {
                saida.push("por".into());
                saida.push("cento".into());
                i += 1;
            }
        } else if c.is_alphabetic() {
            let inicio = i;
            while i < chars.len() && chars[i].is_alphabetic() {
                i += 1;
            }
            let palavra: String = chars[inicio..i].iter().collect();
            saida.push(unificar(&palavra).to_string());
        } else {
            if c == '%' {
                saida.push("por".into());
                saida.push("cento".into());
            }
            i += 1;
        }
    }
    saida
}

fn unificar(palavra: &str) -> &str {
    match palavra {
        "uma" => "um",
        "duas" => "dois",
        "quatorze" => "catorze",
        "duzentas" => "duzentos",
        "trezentas" => "trezentos",
        "quatrocentas" => "quatrocentos",
        "quinhentas" => "quinhentos",
        "seiscentas" => "seiscentos",
        "setecentas" => "setecentos",
        "oitocentas" => "oitocentos",
        "novecentas" => "novecentos",
        outra => outra,
    }
}

/// Converte um token numérico ("19", "1.500", "2,5", "3.14") em palavras.
fn numero_em_palavras(token: &str) -> Vec<String> {
    // Separador de milhar pt-BR: grupos de 3 dígitos depois de '.' (ex.: 1.500, 12.000.000).
    let milhar = {
        let partes: Vec<&str> = token.split('.').collect();
        partes.len() > 1
            && !token.contains(',')
            && partes[0].len() <= 3
            && partes[1..].iter().all(|p| p.len() == 3)
    };
    let (inteira, fracao) = if milhar {
        (token.replace('.', ""), None)
    } else if let Some((a, b)) = token.split_once([',', '.']) {
        (a.to_string(), Some(b.replace(['.', ','], "")))
    } else {
        (token.to_string(), None)
    };
    let mut saida = digitos_em_palavras(&inteira);
    if let Some(f) = fracao {
        saida.push("vírgula".into());
        saida.extend(digitos_em_palavras(&f));
    }
    saida
}

fn digitos_em_palavras(digitos: &str) -> Vec<String> {
    match digitos.parse::<u64>() {
        Ok(n) if n < 1_000_000_000_000 => extenso(n).split(' ').map(String::from).collect(),
        // Números enormes: dígito a dígito.
        _ => digitos.chars().filter_map(|c| c.to_digit(10)).map(|d| extenso(u64::from(d))).collect(),
    }
}

const UNIDADES: [&str; 20] = [
    "zero",
    "um",
    "dois",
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
    "quinze",
    "dezesseis",
    "dezessete",
    "dezoito",
    "dezenove",
];
const DEZENAS: [&str; 10] =
    ["", "", "vinte", "trinta", "quarenta", "cinquenta", "sessenta", "setenta", "oitenta", "noventa"];
const CENTENAS: [&str; 10] = [
    "",
    "cento",
    "duzentos",
    "trezentos",
    "quatrocentos",
    "quinhentos",
    "seiscentos",
    "setecentos",
    "oitocentos",
    "novecentos",
];

/// 0..=999 por extenso.
fn ate_999(n: u64) -> String {
    debug_assert!(n < 1000);
    if n == 100 {
        return "cem".into();
    }
    let (c, resto) = (n / 100, n % 100);
    let parte_resto = if resto < 20 {
        UNIDADES[resto as usize].to_string()
    } else if resto % 10 == 0 {
        DEZENAS[(resto / 10) as usize].to_string()
    } else {
        format!("{} e {}", DEZENAS[(resto / 10) as usize], UNIDADES[(resto % 10) as usize])
    };
    match (c, resto) {
        (0, _) => parte_resto,
        (_, 0) => CENTENAS[c as usize].to_string(),
        _ => format!("{} e {}", CENTENAS[c as usize], parte_resto),
    }
}

/// Cardinal masculino por extenso, até 999.999.999.999.
pub fn extenso(n: u64) -> String {
    if n < 1000 {
        return ate_999(n);
    }
    let escalas: [(u64, &str, &str); 3] =
        [(1_000_000_000, "bilhão", "bilhões"), (1_000_000, "milhão", "milhões"), (1_000, "mil", "mil")];
    let mut partes: Vec<String> = Vec::new();
    let mut resto = n;
    for (valor, singular, plural) in escalas {
        let q = resto / valor;
        if q == 0 {
            continue;
        }
        resto %= valor;
        partes.push(match (q, valor) {
            (1, 1_000) => "mil".into(),
            (1, _) => format!("um {singular}"),
            (_, _) => format!("{} {plural}", ate_999(q)),
        });
    }
    if resto > 0 {
        // "e" antes do último grupo quando ele é < 100 ou centena redonda: "mil e vinte", "mil e cem".
        let conector = resto < 100 || resto.is_multiple_of(100);
        let ultimo = ate_999(resto);
        if conector {
            partes.push(format!("e {ultimo}"));
        } else {
            partes.push(ultimo);
        }
    }
    partes.join(" ")
}

#[cfg(test)]
mod testes {
    use super::*;

    fn p(s: &str) -> String {
        palavras(s).join(" ")
    }

    #[test]
    fn minusculas_e_pontuacao() {
        assert_eq!(p("Bom dia, a todos!"), "bom dia a todos");
        assert_eq!(p("\"ataques Dunlap\"."), "ataques dunlap");
    }

    #[test]
    fn hifen_separa_palavras() {
        assert_eq!(p("Até quinta-feira."), "até quinta feira");
    }

    #[test]
    fn numeros_por_extenso() {
        assert_eq!(p("19"), "dezenove");
        assert_eq!(p("100"), "cem");
        assert_eq!(p("150 a 200"), "cento e cinquenta a duzentos");
        assert_eq!(p("1860"), "mil oitocentos e sessenta");
        assert_eq!(p("1993"), "mil novecentos e noventa e três");
        assert_eq!(p("2000"), "dois mil");
        assert_eq!(p("1020"), "mil e vinte");
        assert_eq!(p("1100"), "mil e cem");
        assert_eq!(p("21.000"), "vinte e um mil");
        assert_eq!(p("1.500"), "mil e quinhentos");
        assert_eq!(p("3.000.000"), "três milhões");
        assert_eq!(p("1.000.001"), "um milhão e um");
    }

    #[test]
    fn decimais_e_porcentagem() {
        assert_eq!(p("2,5"), "dois vírgula cinco");
        assert_eq!(p("80%"), "oitenta por cento");
        assert_eq!(p("80 %"), "oitenta por cento");
    }

    #[test]
    fn genero_unificado() {
        assert_eq!(p("duas reuniões"), p("2 reuniões"));
        assert_eq!(p("uma hora"), "um hora");
        assert_eq!(p("quatorze"), "catorze");
        assert_eq!(p("duzentas pessoas"), p("200 pessoas"));
    }

    #[test]
    fn acentos_sao_mantidos() {
        assert_eq!(p("Reunião"), "reunião");
        assert_ne!(p("reuniao"), p("reunião"));
    }
}
