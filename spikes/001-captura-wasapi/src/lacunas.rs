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

/// De onde veio a duração da lacuna.
#[derive(Clone, Copy, Debug, PartialEq, Eq, Serialize)]
#[serde(rename_all = "snake_case")]
pub enum FonteDuracao {
    /// Diferença entre o QPC do pacote e o esperado.
    Qpc,
    /// TIMESTAMP_ERROR: QPC descartado; duração pela posição do dispositivo.
    PosicaoDispositivo,
    /// TIMESTAMP_ERROR logo após reabrir (a posição recomeça): duração desconhecida,
    /// nenhum zero inserido. A lacuna é registrada mesmo assim (INV-03).
    Desconhecida,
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
    pub fonte_duracao: FonteDuracao,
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
    /// QPC do primeiro quadro usado como referência: o do pacote, ou o estimado pela
    /// posição do dispositivo quando veio TIMESTAMP_ERROR; `None` se não há nenhum confiável.
    pub qpc_referencia_100ns: Option<u64>,
}

/// Linha de `<stream>_lacunas.jsonl` para uma lacuna.
pub fn registro_jsonl(l: &Lacuna, stream: &str, seq: u64, taxa_hz: u32) -> serde_json::Value {
    serde_json::json!({
        "stream": stream,
        "seq": seq,
        "causa": l.causa,
        "duracao_ms": l.duracao_100ns as f64 / 1e4,
        "quadros_zerados": l.quadros_zerados,
        "inicio_saida_s": l.inicio_saida_quadros as f64 / taxa_hz as f64,
        "qpc_esperado_100ns": l.qpc_esperado_100ns,
        "qpc_real_100ns": l.qpc_real_100ns,
        "fonte_duracao": l.fonte_duracao,
    })
}

/// Compara o QPC de cada pacote com o esperado pela contagem de quadros do anterior.
///
/// Com TIMESTAMP_ERROR o QPC do pacote é descartado: a lacuna sai da posição do
/// dispositivo, e o QPC do pacote é estimado (esperado + lacuna) para servir de
/// referência ao próximo. As flags DATA_DISCONTINUITY e a reabertura sempre geram
/// registro, haja ou não timestamp confiável (INV-03).
#[derive(Clone, Debug)]
pub struct DetectorDeLacunas {
    taxa_hz: u32,
    tolerancia_100ns: u64,
    /// (QPC do pacote anterior, estimado se o dele era inválido, `None` se não há
    /// referência confiável; quadros; posição do dispositivo).
    anterior: Option<(Option<u64>, u32, u64)>,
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
    fn duracao_100ns(&self, quadros: i128) -> i128 {
        let taxa = self.taxa_hz as i128;
        let hns = crate::HNS_POR_SEGUNDO as i128;
        let num = quadros * hns;
        if num >= 0 {
            (num + taxa / 2) / taxa
        } else {
            (num - taxa / 2) / taxa
        }
    }

    pub fn processar(&mut self, p: &Pacote) -> Decisao {
        let mut lacuna = None;
        let mut zeros = 0u64;
        let mut desvio = None;
        let mut qpc_referencia = (!p.erro_timestamp).then_some(p.qpc_100ns);
        if let Some((qpc_ant, quadros_ant, pos_ant)) = self.anterior {
            let esperado = qpc_ant.map(|q| q as i128 + self.duracao_100ns(quadros_ant as i128));
            let qpc_confiavel = !p.erro_timestamp && esperado.is_some();
            let esperado_ou_real = esperado.unwrap_or(p.qpc_100ns as i128);
            // (delta em 100 ns, quadros faltando se conhecidos, fonte)
            let (delta, quadros_faltando, fonte) = if qpc_confiavel {
                let esperado = esperado_ou_real;
                let delta = p.qpc_100ns as i128 - esperado;
                desvio = Some(delta as i64);
                let taxa = self.taxa_hz as i128;
                let hns = crate::HNS_POR_SEGUNDO as i128;
                let q = if delta > 0 {
                    (delta * taxa + hns / 2) / hns
                } else {
                    0
                };
                (delta, q, FonteDuracao::Qpc)
            } else if p.primeiro_apos_reabertura {
                // Stream novo: a posição recomeça e o QPC é lixo. Nada a medir.
                (0, 0, FonteDuracao::Desconhecida)
            } else {
                let dq = p.posicao_dispositivo as i128 - (pos_ant as i128 + quadros_ant as i128);
                (
                    self.duracao_100ns(dq),
                    dq.max(0),
                    FonteDuracao::PosicaoDispositivo,
                )
            };
            if p.erro_timestamp && fonte == FonteDuracao::PosicaoDispositivo {
                qpc_referencia = esperado.map(|e| (e + delta).clamp(0, u64::MAX as i128) as u64);
            }
            let tol = self.tolerancia_100ns as i128;
            let causa = if p.primeiro_apos_reabertura {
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
                zeros = quadros_faltando as u64;
                lacuna = Some(Lacuna {
                    inicio_saida_quadros: self.saida_quadros,
                    qpc_esperado_100ns: esperado_ou_real.clamp(0, u64::MAX as i128) as u64,
                    qpc_real_100ns: qpc_referencia.unwrap_or(p.qpc_100ns),
                    duracao_100ns: delta as i64,
                    quadros_zerados: zeros,
                    causa,
                    fonte_duracao: fonte,
                });
            }
        }
        self.saida_quadros += zeros;
        let inicio = self.saida_quadros;
        self.saida_quadros += p.quadros as u64;
        self.anterior = Some((qpc_referencia, p.quadros, p.posicao_dispositivo));
        Decisao {
            lacuna,
            zeros_antes: zeros,
            inicio_saida_quadros: inicio,
            desvio_100ns: desvio,
            qpc_referencia_100ns: qpc_referencia,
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

    fn com_erro_ts(qpc_lixo: u64, posicao: u64, quadros: u32) -> Pacote {
        Pacote {
            qpc_100ns: qpc_lixo,
            posicao_dispositivo: posicao,
            quadros,
            erro_timestamp: true,
            ..Default::default()
        }
    }

    #[test]
    fn erro_de_timestamp_com_descontinuidade_usa_a_posicao_do_dispositivo() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&Pacote {
            qpc_100ns: 0,
            posicao_dispositivo: 0,
            quadros: 480,
            ..Default::default()
        });
        // Posição esperada 480; veio 7680: 7200 quadros perdidos (150 ms). QPC é lixo.
        let mut p = com_erro_ts(u64::MAX - 5, 7_680, 480);
        p.descontinuidade = true;
        let dec = d.processar(&p);
        let l = dec.lacuna.expect("a flag precisa virar lacuna (INV-03)");
        assert_eq!(l.causa, Causa::Descontinuidade);
        assert_eq!(l.fonte_duracao, FonteDuracao::PosicaoDispositivo);
        assert_eq!(l.quadros_zerados, 7_200);
        assert_eq!(l.duracao_100ns, 1_500_000);
        assert_eq!(dec.inicio_saida_quadros, 7_680);
    }

    #[test]
    fn erro_de_timestamp_na_reabertura_registra_duracao_desconhecida() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        d.processar(&pacote(0, 480));
        let mut p = com_erro_ts(42, 0, 480); // posição recomeça no stream novo
        p.primeiro_apos_reabertura = true;
        let l = d
            .processar(&p)
            .lacuna
            .expect("a reabertura precisa virar lacuna");
        assert_eq!(l.causa, Causa::TrocaDeDispositivo);
        assert_eq!(l.fonte_duracao, FonteDuracao::Desconhecida);
        assert_eq!(l.quadros_zerados, 0);
    }

    #[test]
    fn pacote_valido_depois_de_erro_de_timestamp_nao_vira_lacuna_falsa() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        let base = Pacote {
            qpc_100ns: 5_000_000,
            posicao_dispositivo: 0,
            quadros: 480,
            ..Default::default()
        };
        d.processar(&base);
        assert!(d.processar(&com_erro_ts(1, 480, 480)).lacuna.is_none());
        let c = d.processar(&Pacote {
            qpc_100ns: 5_200_000,
            posicao_dispositivo: 960,
            ..base
        });
        assert!(c.lacuna.is_none());
        assert_eq!(c.desvio_100ns, Some(0));
        assert_eq!(c.inicio_saida_quadros, 960);
    }

    #[test]
    fn registro_jsonl_traz_a_fonte_da_duracao() {
        let l = Lacuna {
            inicio_saida_quadros: 48_000,
            qpc_esperado_100ns: 100_000,
            qpc_real_100ns: 1_600_000,
            duracao_100ns: 1_500_000,
            quadros_zerados: 7_200,
            causa: Causa::Descontinuidade,
            fonte_duracao: FonteDuracao::PosicaoDispositivo,
        };
        let linha = registro_jsonl(&l, "mic", 7, 48_000).to_string();
        let v: serde_json::Value = serde_json::from_str(&linha).unwrap();
        assert_eq!(v["fonte_duracao"], "posicao_dispositivo");
        assert_eq!(v["causa"], "descontinuidade");
        assert_eq!(v["duracao_ms"], 150.0);
        assert_eq!(v["inicio_saida_s"], 1.0);
        assert_eq!(v["stream"], "mic");
        assert_eq!(v["seq"], 7);
    }

    #[test]
    fn descontinuidade_no_primeiro_pacote_do_stream_e_normal() {
        let mut d = DetectorDeLacunas::new(48_000, TOL_2MS);
        let mut p = pacote(0, 480);
        p.descontinuidade = true;
        assert!(d.processar(&p).lacuna.is_none());
    }
}
