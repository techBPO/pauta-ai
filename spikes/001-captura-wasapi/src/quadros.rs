//! Timestamp por quadro (R1.1).
//!
//! O WASAPI dá um QPC por pacote, o do primeiro quadro. Dentro do pacote os quadros
//! são contíguos, então o quadro `i` do pacote está em `QPC do pacote + i / taxa`.
//! Nos zeros inseridos numa lacuna, o tempo é contado para trás a partir do
//! pacote seguinte.

/// Pacote já posicionado na saída (uma linha de `<stream>_pacotes.csv`).
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub struct PacoteNaSaida {
    pub inicio_saida_quadros: u64,
    /// QPC de referência do primeiro quadro (`None` se nenhum confiável).
    pub qpc_100ns: Option<u64>,
    pub quadros: u32,
}

/// Onde o quadro caiu.
#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum QpcDoQuadro {
    /// Quadro capturado: QPC do pacote + índice / taxa.
    Capturado(u64),
    /// Zero inserido numa lacuna: QPC do pacote seguinte − distância / taxa.
    Preenchido(u64),
}

/// QPC (100 ns) do quadro `quadro` da saída. `pacotes` em ordem de `inicio_saida_quadros`.
pub fn qpc_do_quadro(pacotes: &[PacoteNaSaida], quadro: u64, taxa_hz: u32) -> Option<QpcDoQuadro> {
    let hns = |q: u64| ((q as u128 * 10_000_000 + taxa_hz as u128 / 2) / taxa_hz as u128) as u64;
    // Primeiro pacote que termina depois do quadro.
    let i = pacotes.partition_point(|p| p.inicio_saida_quadros + p.quadros as u64 <= quadro);
    let p = pacotes.get(i)?;
    let qpc = p.qpc_100ns?;
    if quadro >= p.inicio_saida_quadros {
        Some(QpcDoQuadro::Capturado(
            qpc + hns(quadro - p.inicio_saida_quadros),
        ))
    } else {
        Some(QpcDoQuadro::Preenchido(
            qpc.saturating_sub(hns(p.inicio_saida_quadros - quadro)),
        ))
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    fn pacotes() -> Vec<PacoteNaSaida> {
        vec![
            PacoteNaSaida {
                inicio_saida_quadros: 0,
                qpc_100ns: Some(1_000_000),
                quadros: 480,
            },
            // 7200 zeros (150 ms) entre os dois pacotes.
            PacoteNaSaida {
                inicio_saida_quadros: 7_680,
                qpc_100ns: Some(2_600_000),
                quadros: 480,
            },
        ]
    }

    #[test]
    fn quadro_dentro_do_pacote_soma_indice_sobre_taxa() {
        // 240 quadros a 48 kHz = 5 ms = 50_000.
        assert_eq!(
            qpc_do_quadro(&pacotes(), 0, 48_000),
            Some(QpcDoQuadro::Capturado(1_000_000))
        );
        assert_eq!(
            qpc_do_quadro(&pacotes(), 240, 48_000),
            Some(QpcDoQuadro::Capturado(1_050_000))
        );
        // 100 quadros = 2,0833 ms = 20_833 (arredondado).
        assert_eq!(
            qpc_do_quadro(&pacotes(), 7_780, 48_000),
            Some(QpcDoQuadro::Capturado(2_620_833))
        );
    }

    #[test]
    fn quadro_na_lacuna_conta_para_tras_do_pacote_seguinte() {
        // 6680 quadros antes de 2_600_000: 139,1667 ms = 1_391_667 -> 1_208_333.
        assert_eq!(
            qpc_do_quadro(&pacotes(), 1_000, 48_000),
            Some(QpcDoQuadro::Preenchido(1_208_333))
        );
    }

    #[test]
    fn quadro_depois_do_fim_nao_existe() {
        assert_eq!(qpc_do_quadro(&pacotes(), 8_160, 48_000), None);
    }
}
