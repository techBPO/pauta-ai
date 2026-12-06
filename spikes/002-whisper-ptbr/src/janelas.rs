//! Plano de janelas com sobreposição sobre um áudio de duração conhecida.

/// Janela de áudio, intervalo semiaberto `[inicio_ms, fim_ms)`.
#[derive(Debug, Clone, Copy, PartialEq, Eq)]
pub struct Janela {
    pub inicio_ms: i64,
    pub fim_ms: i64,
}

/// Corta `[0, total_ms)` em janelas de `janela_ms` que se sobrepõem em `sobreposicao_ms`.
/// O passo é `janela_ms - sobreposicao_ms`; a última janela termina em `total_ms` e pode ser menor.
///
/// # Panics
/// Se `sobreposicao_ms >= janela_ms` ou algum valor for negativo.
pub fn planejar(total_ms: i64, janela_ms: i64, sobreposicao_ms: i64) -> Vec<Janela> {
    assert!(total_ms >= 0 && sobreposicao_ms >= 0 && janela_ms > sobreposicao_ms);
    let passo = janela_ms - sobreposicao_ms;
    let mut janelas = Vec::new();
    let mut inicio = 0;
    loop {
        let fim = (inicio + janela_ms).min(total_ms);
        janelas.push(Janela { inicio_ms: inicio, fim_ms: fim });
        if fim >= total_ms {
            return janelas;
        }
        inicio += passo;
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    fn j(inicio_ms: i64, fim_ms: i64) -> Janela {
        Janela { inicio_ms, fim_ms }
    }

    #[test]
    fn corta_com_sobreposicao_e_ultima_menor() {
        assert_eq!(planejar(25_000, 10_000, 2_000), vec![j(0, 10_000), j(8_000, 18_000), j(16_000, 25_000)]);
    }

    #[test]
    fn audio_menor_que_a_janela_vira_uma_janela() {
        assert_eq!(planejar(7_000, 10_000, 2_000), vec![j(0, 7_000)]);
    }

    #[test]
    fn fim_exato_nao_cria_janela_vazia() {
        assert_eq!(planejar(18_000, 10_000, 2_000), vec![j(0, 10_000), j(8_000, 18_000)]);
    }
}
