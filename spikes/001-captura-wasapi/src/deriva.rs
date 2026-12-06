//! Deriva entre o relógio do dispositivo (quadros entregues) e o QPC.

use serde::Serialize;

use crate::HNS_POR_SEGUNDO;

/// Resultado da medição. `ppm` positivo: o dispositivo entregou mais quadros do
/// que o tempo QPC decorrido justifica (relógio do dispositivo adiantado).
#[derive(Clone, Copy, Debug, PartialEq, Serialize)]
pub struct Medida {
    pub ppm: f64,
    /// Diferença acumulada ao final, em ms: `quadros / taxa - tempo QPC`.
    pub ms: f64,
    /// Tempo QPC coberto pela medição, em segundos.
    pub duracao_s: f64,
}

/// Acumula, por seção contínua, quadros recebidos e tempo QPC decorrido.
/// Uma lacuna encerra a seção (os zeros inseridos vêm do próprio QPC e
/// mascarariam a deriva).
#[derive(Clone, Debug)]
pub struct MedidorDeDeriva {
    taxa_hz: u32,
    /// Seções encerradas: (quadros entre o primeiro e o último pacote, tempo QPC em 100 ns).
    secoes: Vec<(u64, u64)>,
    /// Seção aberta: (QPC do primeiro pacote, QPC do último pacote, quadros antes do último).
    atual: Option<(u64, u64, u64)>,
    /// Quadros do último pacote registrado na seção aberta.
    quadros_ultimo: u32,
}

impl MedidorDeDeriva {
    pub fn new(taxa_hz: u32) -> Self {
        Self {
            taxa_hz,
            secoes: Vec::new(),
            atual: None,
            quadros_ultimo: 0,
        }
    }

    /// Registra um pacote recebido.
    pub fn registrar(&mut self, qpc_100ns: u64, quadros: u32) {
        self.atual = Some(match self.atual {
            None => (qpc_100ns, qpc_100ns, 0),
            Some((inicio, _, acumulado)) => {
                (inicio, qpc_100ns, acumulado + self.quadros_ultimo as u64)
            }
        });
        self.quadros_ultimo = quadros;
    }

    /// Registra um pacote com TIMESTAMP_ERROR: o QPC dele não serve, então a seção
    /// atual termina no pacote anterior e a próxima começa no próximo QPC válido.
    /// Sem isso, o próximo pacote válido misturaria QPC posterior com a contagem
    /// de quadros anterior.
    pub fn registrar_sem_timestamp(&mut self) {
        self.quebrar_secao();
    }

    /// Encerra a seção atual; o próximo pacote começa outra.
    pub fn quebrar_secao(&mut self) {
        if let Some((inicio, ultimo, quadros)) = self.atual.take()
            && ultimo > inicio
        {
            self.secoes.push((quadros, ultimo - inicio));
        }
        self.quadros_ultimo = 0;
    }

    /// Medida combinada de todas as seções.
    pub fn medida(&self) -> Option<Medida> {
        let mut quadros = 0u64;
        let mut hns = 0u64;
        let abertas = self
            .atual
            .filter(|(i, u, _)| u > i)
            .map(|(i, u, q)| (q, u - i));
        for (q, h) in self.secoes.iter().copied().chain(abertas) {
            quadros += q;
            hns += h;
        }
        if hns == 0 {
            return None;
        }
        let duracao_s = hns as f64 / HNS_POR_SEGUNDO as f64;
        let audio_s = quadros as f64 / self.taxa_hz as f64;
        let excesso_s = audio_s - duracao_s;
        Some(Medida {
            ppm: excesso_s / duracao_s * 1e6,
            ms: excesso_s * 1e3,
            duracao_s,
        })
    }
}

/// Deriva de `a` em relação a `b` (`a - b`). Os ms são projetados sobre a menor
/// das duas durações, para não misturar janelas de tamanhos diferentes.
pub fn deriva_entre(a: &Medida, b: &Medida) -> Medida {
    let ppm = a.ppm - b.ppm;
    let duracao_s = a.duracao_s.min(b.duracao_s);
    Medida {
        ppm,
        ms: ppm * duracao_s / 1e3,
        duracao_s,
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    fn perto(a: f64, b: f64) -> bool {
        (a - b).abs() < 1e-6
    }

    #[test]
    fn sem_pacotes_nao_ha_medida() {
        assert!(MedidorDeDeriva::new(48_000).medida().is_none());
    }

    #[test]
    fn dez_ppm_em_600s_a_48k() {
        // 600 s a 48 kHz = 28_800_000 quadros. 288 a mais = 6 ms = 10 ppm.
        let mut m = MedidorDeDeriva::new(48_000);
        m.registrar(0, 28_800_288);
        m.registrar(6_000_000_000, 480);
        let r = m.medida().unwrap();
        assert!(perto(r.ppm, 10.0), "ppm = {}", r.ppm);
        assert!(perto(r.ms, 6.0), "ms = {}", r.ms);
        assert!(perto(r.duracao_s, 600.0));
    }

    #[test]
    fn menos_33_ppm_em_300s_a_44100() {
        // 300 s a 44,1 kHz = 13_230_000 quadros. 441 a menos = -10 ms = -33,33 ppm.
        let mut m = MedidorDeDeriva::new(44_100);
        m.registrar(1_000_000, 13_229_559);
        m.registrar(3_001_000_000, 441);
        let r = m.medida().unwrap();
        assert!(perto(r.ms, -10.0), "ms = {}", r.ms);
        assert!((r.ppm - (-100.0 / 3.0)).abs() < 1e-6, "ppm = {}", r.ppm);
    }

    #[test]
    fn secoes_sao_combinadas_ignorando_o_intervalo_entre_elas() {
        let mut m = MedidorDeDeriva::new(48_000);
        // Seção 1: 300 s com 144 quadros a mais.
        m.registrar(0, 14_400_144);
        m.registrar(3_000_000_000, 480);
        m.quebrar_secao();
        // Seção 2 começa 200 s depois e também tem 300 s com 144 a mais.
        m.registrar(5_000_000_000, 14_400_144);
        m.registrar(8_000_000_000, 480);
        let r = m.medida().unwrap();
        assert!(perto(r.duracao_s, 600.0));
        assert!(perto(r.ms, 6.0), "ms = {}", r.ms);
        assert!(perto(r.ppm, 10.0), "ppm = {}", r.ppm);
    }

    #[test]
    fn pacote_sem_timestamp_encerra_a_secao() {
        let mut m = MedidorDeDeriva::new(48_000);
        // Seção A: 480 quadros em exatos 10 ms.
        m.registrar(0, 480);
        m.registrar(100_000, 480);
        // Pacote com TIMESTAMP_ERROR no meio.
        m.registrar_sem_timestamp();
        // Seção B, 1 s depois: 480 quadros em 10,001 ms.
        m.registrar(10_000_000, 480);
        m.registrar(10_100_010, 480);
        // Total: 960 quadros (20 ms) em 20,001 ms -> -0,001 ms e -1e6/20001 ppm.
        let r = m.medida().unwrap();
        assert!(perto(r.duracao_s, 0.020001), "duracao = {}", r.duracao_s);
        assert!(perto(r.ms, -0.001), "ms = {}", r.ms);
        assert!(
            (r.ppm - (-49.997_500_124_993_75)).abs() < 1e-6,
            "ppm = {}",
            r.ppm
        );
    }

    #[test]
    fn deriva_entre_streams_e_a_diferenca() {
        let a = Medida {
            ppm: 10.0,
            ms: 6.0,
            duracao_s: 600.0,
        };
        let b = Medida {
            ppm: -5.0,
            ms: -3.0,
            duracao_s: 600.0,
        };
        let r = deriva_entre(&a, &b);
        assert!(perto(r.ppm, 15.0));
        assert!(perto(r.ms, 9.0));
        assert!(perto(r.duracao_s, 600.0));
    }
}
