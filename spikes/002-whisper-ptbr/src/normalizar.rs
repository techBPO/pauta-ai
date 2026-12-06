//! Normalização de texto em pt-BR para o WER.
//!
//! Regras, aplicadas igualmente à referência e à hipótese:
//! 1. minúsculas; acentos são mantidos (errar o acento conta como erro);
//! 2. pontuação vira separador; hífen separa palavras ("quinta-feira" -> "quinta feira");
//! 3. números em algarismos viram cardinais por extenso ("19" -> "dezenove",
//!    "1.500" -> "mil e quinhentos", "2,5" -> "dois vírgula cinco", "80%" -> "oitenta por cento");
//! 4. o gênero dos numerais é unificado no masculino ("duas" -> "dois", "duzentas" ->
//!    "duzentos") e "quatorze" vira "catorze", para que "2 reuniões" e "duas reuniões"
//!    não contem como erro. "uma" só vira "um" dentro de expressão numérica ("vinte e
//!    uma", "uma mil", "uma vírgula cinco"); como artigo ("uma reunião", "uma vírgula
//!    na frase") fica como está.

/// Texto normalizado como sequência de palavras.
pub fn palavras(texto: &str) -> Vec<String> {
    let minusculo = texto.to_lowercase();
    let chars: Vec<char> = minusculo.chars().collect();
    let mut saida: Vec<String> = Vec::new();
    let mut indices_uma = Vec::new();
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
            if palavra == "uma" {
                indices_uma.push(saida.len() - 1);
            }
        } else {
            if c == '%' {
                saida.push("por".into());
                saida.push("cento".into());
            }
            i += 1;
        }
    }
    for k in indices_uma {
        let depois_de_numero = k >= 2 && saida[k - 1] == "e" && eh_numeral(&saida[k - 2]);
        // "uma mil" é numeral; "uma vírgula" só se vier número depois ("uma vírgula cinco"),
        // senão é artigo ("uma vírgula na frase").
        let antes_de_escala = match saida.get(k + 1).map(String::as_str) {
            Some("mil") => true,
            Some("vírgula") => saida.get(k + 2).is_some_and(|p| eh_numeral(p)),
            _ => false,
        };
        if depois_de_numero || antes_de_escala {
            saida[k] = "um".into();
        }
    }
    saida
}

/// Palavra que é parte de um cardinal por extenso (já unificado no masculino).
fn eh_numeral(p: &str) -> bool {
    UNIDADES.contains(&p)
        || DEZENAS[2..].contains(&p)
        || CENTENAS[1..].contains(&p)
        || matches!(p, "cem" | "mil" | "milhão" | "milhões" | "bilhão" | "bilhões")
}

fn unificar(palavra: &str) -> &str {
    match palavra {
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
    // pt-BR: '.' separa milhar (grupos de 3 dígitos: 1.500, 12.000.000) e ',' separa o
    // decimal (1.234,56). Um '.' que não forma grupos de milhar é decimal (3.14).
    let (antes_virgula, depois_virgula) = match token.split_once(',') {
        Some((a, b)) => (a, Some(b)),
        None => (token, None),
    };
    let milhar = {
        let partes: Vec<&str> = antes_virgula.split('.').collect();
        partes.len() > 1 && partes[0].len() <= 3 && partes[1..].iter().all(|p| p.len() == 3)
    };
    let (inteira, fracao) = if milhar {
        (antes_virgula.replace('.', ""), depois_virgula.map(|f| f.replace(['.', ','], "")))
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
        // Milhar e decimal pt-BR juntos.
        assert_eq!(p("1.234,56"), "mil duzentos e trinta e quatro vírgula cinquenta e seis");
        assert_eq!(p("12.500,75"), "doze mil e quinhentos vírgula setenta e cinco");
        // Ponto decimal (estilo inglês) continua decimal quando não é grupo de milhar.
        assert_eq!(p("3.14"), "três vírgula catorze");
    }

    #[test]
    fn genero_unificado() {
        assert_eq!(p("duas reuniões"), p("2 reuniões"));
        // "uma" só vira "um" dentro de expressão numérica; como artigo fica como está.
        assert_ne!(p("uma reunião"), p("um reunião"));
        assert_eq!(p("uma reunião"), "uma reunião");
        assert_eq!(p("vinte e uma pessoas"), p("21 pessoas"));
        assert_eq!(p("uma mil"), "um mil");
        // "vírgula" só indica número se vier um número depois.
        assert_eq!(p("uma vírgula na frase"), "uma vírgula na frase");
        assert_eq!(p("uma vírgula cinco"), p("1,5"));
        assert_eq!(p("quatorze"), "catorze");
        assert_eq!(p("duzentas pessoas"), p("200 pessoas"));
    }

    #[test]
    fn acentos_sao_mantidos() {
        assert_eq!(p("Reunião"), "reunião");
        assert_ne!(p("reuniao"), p("reunião"));
    }
}
