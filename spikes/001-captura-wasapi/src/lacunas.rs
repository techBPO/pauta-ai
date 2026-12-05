//! Detector de lacunas (INV-03) e linha do tempo monotônica (INV-02).

use serde::Serialize;

/// Um pacote entregue por `IAudioCaptureClient::GetBuffer`.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Pacote {
    /// Timestamp QPC do primeiro quadro, em unidades de 100 ns.
    pub qpc_100ns: u64,
    /// Posição do dispositivo (em quadros) do primeiro quadro.
    pub posicao_dispositivo: u64,
    /// Quantidade de quadros no pacote.
    pub quadros: u32,
    /// AUDCLNT_BUFFERFLAGS_DATA_DISCONTINUITY.
    pub descontinuidade: bool,
    /// AUDCLNT_BUFFERFLAGS_SILENT.
    pub silencioso: bool,
    /// AUDCLNT_BUFFERFLAGS_TIMESTAMP_ERROR.
    pub erro_timestamp: bool,
    /// Primeiro pacote depois de reabrir o stream (troca de dispositivo ou erro).
    pub primeiro_apos_reabertura: bool,
}

/// Por que o QPC do pacote não bateu com o esperado.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum Causa {
    /// O WASAPI marcou DATA_DISCONTINUITY: houve perda (glitch).
    Descontinuidade,
    /// Lacuna sem a flag: no loopback, é a saída sem nada tocando (o motor não entrega pacotes).
    SemPacotes,
    /// Primeiro pacote depois de reabrir o stream.
    TrocaDeDispositivo,
    /// O pacote começou antes do fim do anterior (timestamp voltou).
    Sobreposicao,
}

/// Uma lacuna registrada.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
pub struct Lacuna {
    /// Posição, na saída (em quadros), onde a lacuna começa.
    pub inicio_saida_quadros: u64,
    pub qpc_esperado_100ns: u64,
    pub qpc_real_100ns: u64,
    /// `qpc_real - qpc_esperado`; negativo em caso de sobreposição.
    pub duracao_100ns: i64,
    /// Quadros de silêncio inseridos na saída para manter o alinhamento com o QPC.
    pub quadros_zerados: u64,
    pub causa: Causa,
}

/// O que fazer com um pacote.
#[derive(Clone, Copy, Debug, Default, PartialEq, Eq)]
pub struct Decisao {
    pub lacuna: Option<Lacuna>,
    /// Quadros de zeros a escrever antes do pacote.
    pub zeros_antes: u64,
    /// Posição, na saída, do primeiro quadro do pacote (já contando os zeros).
    pub inicio_saida_quadros: u64,
    /// `qpc_real - qpc_esperado` deste pacote (jitter); `None` no primeiro.
    pub desvio_100ns: Option<i64>,
}

/// Compara o QPC de cada pacote com o esperado pela contagem de quadros do anterior.
#[derive(Clone, Debug)]
pub struct DetectorDeLacunas {
    taxa_hz: u32,
    tolerancia_100ns: u64,
    anterior: Option<(u64, u32)>,
    saida_quadros: u64,
}

impl DetectorDeLacunas {
    pub fn new(taxa_hz: u32, tolerancia_100ns: u64) -> Self {
        Self {
            taxa_hz,
            tolerancia_100ns,
            anterior: None,
            saida_quadros: 0,
        }
    }

    /// Duração de `quadros` em unidades de 100 ns, arredondada.
    fn duracao_100ns(&self, quadros: u32) -> u64 {
        let taxa = self.taxa_hz as u64;
        (quadros as u64 * crate::HNS_POR_SEGUNDO + taxa / 2) / taxa
    }

    pub fn processar(&mut self, p: &Pacote) -> Decisao {
        let mut lacuna = None;
        let mut zeros = 0u64;
        let mut desvio = None;
        if let Some((qpc_ant, quadros_ant)) = self.anterior {
            let esperado = qpc_ant + self.duracao_100ns(quadros_ant);
            let delta = p.qpc_100ns as i64 - esperado as i64;
            desvio = Some(delta);
            let tol = self.tolerancia_100ns as i64;
            // Com TIMESTAMP_ERROR o QPC não é confiável: só a contagem vale.
            let causa = if p.erro_timestamp {
                None
            } else if p.primeiro_apos_reabertura {
                Some(Causa::TrocaDeDispositivo)
            } else if delta > tol {
                Some(if p.descontinuidade {
                    Causa::Descontinuidade
                } else {
                    Causa::SemPacotes
                })
            } else if delta < -tol {
                Some(Causa::Sobreposicao)
            } else if p.descontinuidade {
                // Flag sem atraso mensurável: registra mesmo assim (INV-03).
                Some(Causa::Descontinuidade)
            } else {
                None
            };
            if let Some(causa) = causa {
                if delta > 0 {
                    let taxa = self.taxa_hz as i128;
                    let hns = crate::HNS_POR_SEGUNDO as i128;
                    zeros = ((delta as i128 * taxa + hns / 2) / hns) as u64;
                }
                lacuna = Some(Lacuna {
                    inicio_saida_quadros: self.saida_quadros,
                    qpc_esperado_100ns: esperado,
                    qpc_real_100ns: p.qpc_100ns,
                    duracao_100ns: delta,
                    quadros_zerados: zeros,
                    causa,
                });
            }
        }
        self.saida_quadros += zeros;
        let inicio = self.saida_quadros;
        self.saida_quadros += p.quadros as u64;
        self.anterior = Some((p.qpc_100ns, p.quadros));
        Decisao {
            lacuna,
            zeros_antes: zeros,
            inicio_saida_quadros: inicio,
            desvio_100ns: desvio,
        }
    }

    /// Total de quadros escritos na saída (pacotes + zeros).
    pub fn quadros_na_saida(&self) -> u64 {
        self.saida_quadros
    }
}

#[cfg(test)]
mod testes {
    use super::*;

    const TOL_2MS: u64 = 20_000;

    fn pacote(qpc: u64, quadros: u32) -> Pacote {
        Pacote {
            qpc_100ns: qpc,
            quadros,
            ..Default::default()
        }
    }

    #[test]
    fn pacotes_contiguos_a_48k_nao_geram_lacuna() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        // 480 quadros a 48 kHz = 10 ms = 100_000 unidades de 100 ns.
        let a = d.processar(&pacote(5_000_000, 480));
        let b = d.processar(&pacote(5_100_000, 480));
        let c = d.processar(&pacote(5_200_000, 480));
        assert_eq!(a.inicio_saida_quadros, 0);
        assert_eq!(b.inicio_saida_quadros, 480);
        assert_eq!(c.inicio_saida_quadros, 960);
        assert!(a.lacuna.is_none() && b.lacuna.is_none() && c.lacuna.is_none());
        assert_eq!(d.quadros_na_saida(), 1440);
    }

    #[test]
    fn pacotes_contiguos_a_44100_nao_geram_lacuna() {
        let mut d = DetectorDeLacunas::new(44_100, TOL_2MS);
        // 441 quadros a 44,1 kHz = 10 ms.
        d.processar(&pacote(0, 441));
        let b = d.processar(&pacote(100_000, 441));
        assert!(b.lacuna.is_none());
        assert_eq!(b.inicio_saida_quadros, 441);
    }

    #[test]
    fn atraso_de_150ms_vira_lacuna_sem_pacotes_com_7200_zeros() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&pacote(0, 480));
        // Esperado em 100_000; chegou em 1_600_000: 150 ms = 7200 quadros a 48 kHz.
        let b = d.processar(&pacote(1_600_000, 480));
        let l = b.lacuna.expect("deveria registrar lacuna");
        assert_eq!(l.causa, Causa::SemPacotes);
        assert_eq!(l.qpc_esperado_100ns, 100_000);
        assert_eq!(l.qpc_real_100ns, 1_600_000);
        assert_eq!(l.duracao_100ns, 1_500_000);
        assert_eq!(l.quadros_zerados, 7200);
        assert_eq!(l.inicio_saida_quadros, 480);
        assert_eq!(b.zeros_antes, 7200);
        assert_eq!(b.inicio_saida_quadros, 7680);
        assert_eq!(d.quadros_na_saida(), 8160);
    }

    #[test]
    fn atraso_com_flag_de_descontinuidade_vira_descontinuidade() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&pacote(0, 480));
        let mut p = pacote(400_000, 480); // 30 ms de atraso = 1440 quadros
        p.descontinuidade = true;
        let l = d.processar(&p).lacuna.expect("deveria registrar lacuna");
        assert_eq!(l.causa, Causa::Descontinuidade);
        assert_eq!(l.quadros_zerados, 1440);
    }

    #[test]
    fn jitter_dentro_da_tolerancia_nao_e_lacuna() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&pacote(0, 480));
        let b = d.processar(&pacote(103_000, 480)); // +0,3 ms
        let c = d.processar(&pacote(200_500, 480)); // -0,25 ms em relação a 203_000
        assert!(b.lacuna.is_none() && c.lacuna.is_none());
        assert_eq!(c.inicio_saida_quadros, 960);
        // O desvio de cada pacote em relação ao esperado fica exposto (jitter).
        assert_eq!(b.desvio_100ns, Some(3_000));
        assert_eq!(c.desvio_100ns, Some(-2_500));
    }

    #[test]
    fn primeiro_pacote_nao_tem_desvio() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        assert_eq!(d.processar(&pacote(0, 480)).desvio_100ns, None);
    }

    #[test]
    fn timestamp_que_volta_vira_sobreposicao_sem_zeros() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&pacote(1_000_000, 480));
        // Esperado em 1_100_000; chegou 5 ms antes.
        let b = d.processar(&pacote(1_050_000, 480));
        let l = b.lacuna.expect("deveria registrar sobreposição");
        assert_eq!(l.causa, Causa::Sobreposicao);
        assert_eq!(l.duracao_100ns, -50_000);
        assert_eq!(l.quadros_zerados, 0);
        assert_eq!(b.inicio_saida_quadros, 480);
    }

    #[test]
    fn primeiro_pacote_apos_reabertura_vira_troca_de_dispositivo() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&pacote(0, 480));
        let mut p = pacote(2_100_000, 480); // 200 ms depois do esperado
        p.primeiro_apos_reabertura = true;
        p.descontinuidade = true;
        let l = d.processar(&p).lacuna.expect("deveria registrar a troca");
        assert_eq!(l.causa, Causa::TrocaDeDispositivo);
        assert_eq!(l.quadros_zerados, 9600);
    }

    #[test]
    fn descontinuidade_no_primeiro_pacote_do_stream_e_normal() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        let mut p = pacote(0, 480);
        p.descontinuidade = true;
        assert!(d.processar(&p).lacuna.is_none());
    }
}
