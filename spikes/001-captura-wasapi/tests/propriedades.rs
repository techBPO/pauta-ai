//! Property tests de INV-02 (timestamps monotônicos) e INV-03 (nenhuma lacuna
//! passa em silêncio).
//!
//! O gerador monta uma linha do tempo "verdadeira" a partir de tamanhos de pacote
//! e lacunas injetadas; o valor esperado vem do gerador, não do detector.

use captura_wasapi::lacunas::{DetectorDeLacunas, Pacote};
use proptest::prelude::*;

const TOL_100NS: u64 = 20_000; // 2 ms

fn taxa() -> impl Strategy<Value = u32> {
    prop_oneof![Just(16_000u32), Just(44_100), Just(48_000), Just(96_000)]
}

/// Lacuna injetada antes de cada pacote: zero (contíguo) ou maior que a tolerância.
fn lacuna() -> impl Strategy<Value = u64> {
    prop_oneof![
        4 => Just(0u64),
        1 => (TOL_100NS + 100)..100_000_000u64, // até 10 s
    ]
}

proptest! {
    #![proptest_config(ProptestConfig::with_cases(512))]

    #[test]
    fn toda_lacuna_injetada_e_registrada_e_a_saida_e_monotonica(
        taxa in taxa(),
        pacotes in prop::collection::vec((1u32..4000, lacuna()), 1..200),
        inicio in 0u64..1_000_000_000_000,
    ) {
        let mut d = DetectorDeLacunas::new(taxa, TOL_100NS);
        // Tempo verdadeiro em 100 ns * taxa (racional exato: evita erro acumulado).
        let mut t_escalado: u128 = inicio as u128 * taxa as u128;
        let mut ultimo_inicio: Option<u64> = None;
        let mut lacunas_injetadas = 0usize;
        let mut lacunas_registradas = 0usize;
        let mut soma_quadros = 0u64;
        let mut soma_zeros = 0u64;

        for (i, (quadros, gap)) in pacotes.iter().enumerate() {
            if i > 0 && *gap > 0 {
                t_escalado += *gap as u128 * taxa as u128;
                lacunas_injetadas += 1;
            }
            let qpc = (t_escalado / taxa as u128) as u64;
            let decisao = d.processar(&Pacote { qpc_100ns: qpc, quadros: *quadros, ..Default::default() });

            // INV-02: o início de cada pacote na saída é estritamente crescente.
            if let Some(anterior) = ultimo_inicio {
                prop_assert!(decisao.inicio_saida_quadros > anterior);
            }
            ultimo_inicio = Some(decisao.inicio_saida_quadros);

            if let Some(l) = decisao.lacuna {
                lacunas_registradas += 1;
                prop_assert!(i > 0 && *gap > 0, "lacuna falsa no pacote {}", i);
                // Zeros inseridos = lacuna injetada convertida em quadros (±1 por arredondamento).
                let esperado = (*gap as f64 * taxa as f64 / 1e7).round() as i64;
                prop_assert!((l.quadros_zerados as i64 - esperado).abs() <= 1,
                    "zeros {} vs esperado {}", l.quadros_zerados, esperado);
                prop_assert_eq!(l.quadros_zerados, decisao.zeros_antes);
            } else {
                prop_assert_eq!(decisao.zeros_antes, 0);
            }
            soma_quadros += *quadros as u64;
            soma_zeros += decisao.zeros_antes;
            t_escalado += *quadros as u128 * 10_000_000u128;
        }

        // INV-03: nenhuma lacuna injetada passa sem registro.
        prop_assert_eq!(lacunas_registradas, lacunas_injetadas);
        prop_assert_eq!(d.quadros_na_saida(), soma_quadros + soma_zeros);
    }
}
