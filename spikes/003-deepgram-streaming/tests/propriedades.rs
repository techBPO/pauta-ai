//! Property tests da reconexão (INV-02 aplicada aos finais do Deepgram).
//!
//! Propriedade principal: depois de N quedas em pontos arbitrários do áudio, a sequência de
//! segmentos finais emitidos em cada canal é monotônica em tempo (`startMs ≤ endMs`, em ordem),
//! sem sobreposição, sem palavra duplicada, e nenhuma palavra fica de fora (nem as que já tinham
//! sido finalizadas antes de uma queda, nem as que a queda interrompeu).
//!
//! O "servidor" aqui é um modelo do comportamento documentado do Deepgram: cada conexão recomeça
//! os tempos do zero; os finais cobrem regiões contíguas cortadas no silêncio entre palavras;
//! finais ainda não entregues quando a conexão cai se perdem; tempos de palavra têm tremor de
//! até ±15 ms; fragmentos de palavra com menos de 50 ms na borda do áudio reenviado não são
//! reconhecidos; o último trecho é finalizado pelo CloseStream.

use std::collections::HashMap;

use deepgram_streaming::reconexao::{
    Backoff, Evento, Montador, PalavraRel, Quadro, ResultadoRel, Segmento, Transmissor,
};
use proptest::prelude::*;

const TAXA: u32 = 16_000;
const QUADRO_MS: i64 = 20;
const AMOSTRAS_POR_MS: i64 = (TAXA / 1000) as i64;

#[derive(Clone, Debug)]
struct PalavraIdeal {
    id: String,
    ini: i64,
    fim: i64,
}

/// Gerador pseudoaleatório simples para as escolhas do servidor (cortes, latência, tremor).
struct Rng(u64);
impl Rng {
    fn proximo(&mut self) -> u64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        self.0
    }
    fn ate(&mut self, n: i64) -> i64 {
        if n <= 0 { 0 } else { (self.proximo() % n as u64) as i64 }
    }
}

fn palavras_do_canal(canal: usize, duracoes_e_pausas: &[(i64, i64)]) -> Vec<PalavraIdeal> {
    let mut t = 0;
    duracoes_e_pausas
        .iter()
        .enumerate()
        .map(|(i, &(dur, pausa))| {
            t += pausa;
            let p = PalavraIdeal { id: format!("c{canal}w{i}"), ini: t, fim: t + dur };
            t += dur;
            p
        })
        .collect()
}

/// Resultados que o servidor-modelo entrega numa conexão que começou em `offset` ms do áudio e
/// recebeu áudio até `ate` ms. `ultima` = a conexão termina com CloseStream (tudo é finalizado).
#[allow(clippy::too_many_arguments)]
fn servidor(
    palavras: &[PalavraIdeal],
    canal: usize,
    conexao: u32,
    offset: i64,
    ate: i64,
    ultima: bool,
    rng: &mut Rng,
) -> Vec<ResultadoRel> {
    let latencia = if ultima { 0 } else { rng.ate(1500) };
    let rel = |ms: i64| (ms - offset) as f64 / 1000.0;
    let mut saida = Vec::new();
    let mut inicio_regiao = offset;
    let mut na_regiao: Vec<PalavraRel> = Vec::new();

    let visiveis: Vec<(usize, &PalavraIdeal)> =
        palavras.iter().enumerate().filter(|(_, p)| p.fim > offset && p.ini < ate).collect();
    for (k, (i, p)) in visiveis.iter().enumerate() {
        if p.fim > ate {
            break; // palavra cortada pela queda: nunca finalizada nesta conexão
        }
        let ini = p.ini.max(offset);
        if p.fim - ini < 50 {
            continue; // fragmento curto na borda do reenvio: não vira palavra
        }
        let ini_rep = (ini + rng.ate(31) - 15).max(inicio_regiao);
        let mut fim_rep = p.fim + rng.ate(31) - 15;
        if fim_rep <= ini_rep {
            fim_rep = ini_rep + 1;
        }
        na_regiao.push(PalavraRel {
            texto: p.id.clone(),
            inicio_s: rel(ini_rep),
            fim_s: rel(fim_rep),
            falante: None,
        });

        // parcial de vez em quando (não deve alterar nada)
        if rng.ate(3) == 0 {
            saida.push(ResultadoRel {
                conexao,
                canal,
                inicio_s: rel(inicio_regiao),
                duracao_s: rel(p.fim) - rel(inicio_regiao),
                is_final: false,
                speech_final: false,
                transcricao: String::new(),
                palavras: na_regiao.clone(),
            });
        }

        // corte da região no silêncio depois desta palavra
        let proxima_ini = palavras.get(i + 1).map(|q| q.ini).unwrap_or(ate.max(p.fim));
        let ultima_visivel = k + 1 == visiveis.len();
        if rng.ate(2) == 0 || ultima_visivel {
            let corte = (p.fim + rng.ate(proxima_ini - p.fim + 1)).min(ate);
            if corte + latencia > ate && !ultima {
                break; // o final ainda não tinha chegado quando a conexão caiu
            }
            let texto = na_regiao.iter().map(|w| w.texto.as_str()).collect::<Vec<_>>().join(" ");
            saida.push(ResultadoRel {
                conexao,
                canal,
                inicio_s: rel(inicio_regiao),
                duracao_s: rel(corte) - rel(inicio_regiao),
                is_final: true,
                speech_final: true,
                transcricao: texto,
                palavras: std::mem::take(&mut na_regiao),
            });
            inicio_regiao = corte;
        }
    }
    if ultima && ate > inicio_regiao {
        // CloseStream: o resto (às vezes só silêncio) vira um último final
        let texto = na_regiao.iter().map(|w| w.texto.as_str()).collect::<Vec<_>>().join(" ");
        saida.push(ResultadoRel {
            conexao,
            canal,
            inicio_s: rel(inicio_regiao),
            duracao_s: rel(ate) - rel(inicio_regiao),
            is_final: true,
            speech_final: false,
            transcricao: texto,
            palavras: na_regiao,
        });
    }
    saida
}

struct Simulacao {
    finais: Vec<Segmento>,
    instantaneos: Vec<Vec<Segmento>>,
    lacunas: usize,
}

fn simular(canais_palavras: &[Vec<PalavraIdeal>], quedas: &[i64], semente: u64) -> Simulacao {
    let canais = canais_palavras.len();
    let ultimo_fim = canais_palavras.iter().flatten().map(|p| p.fim).max().unwrap_or(0);
    let total = ((ultimo_fim + 500) / QUADRO_MS + 1) * QUADRO_MS;
    let mut quedas: Vec<i64> = quedas.iter().map(|&q| q % total).filter(|&q| q > 0).collect();
    quedas.sort_unstable();
    quedas.dedup();

    let mut rng = Rng(semente | 1);
    let mut t = Transmissor::new(TAXA, canais as u16);
    let mut m = Montador::new(canais);
    let mut finais = Vec::new();
    let mut instantaneos = Vec::new();
    let mut produzido = 0i64;
    let mut offset = 0.0f64;
    let mut conexao = m.nova_conexao(offset);

    for k in 0..=quedas.len() {
        let ultima = k == quedas.len();
        let fim = if ultima { total } else { quedas[k] };
        while produzido < fim {
            let amostras = vec![0i16; (QUADRO_MS * AMOSTRAS_POR_MS) as usize * canais];
            t.produzir(Quadro { inicio: (produzido * AMOSTRAS_POR_MS) as u64, amostras });
            produzido += QUADRO_MS;
        }
        while t.proximo().is_some() {}
        let ate = t.enviado_ate() as i64 / AMOSTRAS_POR_MS;

        let mut resultados: Vec<ResultadoRel> = Vec::new();
        for (canal, palavras) in canais_palavras.iter().enumerate() {
            resultados.extend(servidor(
                palavras,
                canal,
                conexao,
                offset.round() as i64,
                ate,
                ultima,
                &mut rng,
            ));
        }
        // canais chegam intercalados em ordem arbitrária, mas cada canal em ordem
        let mut por_canal: Vec<std::collections::VecDeque<ResultadoRel>> = vec![Default::default(); canais];
        for r in resultados {
            por_canal[r.canal].push_back(r);
        }
        while por_canal.iter().any(|f| !f.is_empty()) {
            let c = rng.ate(canais as i64) as usize;
            if let Some(r) = por_canal[c].pop_front() {
                match m.processar(&r) {
                    Evento::Final(s) => finais.push(s),
                    Evento::Parcial(s) => assert!(!s.final_),
                    _ => {}
                }
                t.confirmar_ms(m.confirmado_ms());
            }
        }
        if !ultima {
            instantaneos.push(finais.clone());
            let r = t.reconectar();
            offset = r.offset_ms;
            conexao = m.nova_conexao(offset);
        }
    }
    Simulacao { finais, instantaneos, lacunas: m.lacunas().len() }
}

fn estrategia_canal() -> impl Strategy<Value = Vec<(i64, i64)>> {
    prop::collection::vec((100i64..600, 80i64..1500), 1..30)
}

proptest! {
    #![proptest_config(ProptestConfig { cases: 512, ..ProptestConfig::default() })]

    #[test]
    fn finais_monotonicos_sem_sobreposicao_sem_duplicata_e_sem_perda(
        canais in prop::collection::vec(estrategia_canal(), 1..=2),
        quedas in prop::collection::vec(1i64..60_000, 0..6),
        semente in any::<u64>(),
    ) {
        let ideais: Vec<Vec<PalavraIdeal>> =
            canais.iter().enumerate().map(|(c, v)| palavras_do_canal(c, v)).collect();
        let sim = simular(&ideais, &quedas, semente);

        for (c, ideal) in ideais.iter().enumerate() {
            let segs: Vec<&Segmento> = sim.finais.iter().filter(|s| s.canal == c).collect();
            // INV-02: startMs ≤ endMs e ordem; sem sobreposição entre finais do mesmo canal
            for s in &segs {
                prop_assert!(s.start_ms <= s.end_ms, "start > end: {s:?}");
            }
            for par in segs.windows(2) {
                prop_assert!(par[1].start_ms >= par[0].end_ms, "sobreposição: {:?} / {:?}", par[0], par[1]);
            }
            // cada palavra ideal aparece exatamente uma vez, na ordem
            let emitidas: Vec<&str> = segs.iter().flat_map(|s| s.palavras.iter().map(|p| p.texto.as_str())).collect();
            let mut contagem: HashMap<&str, usize> = HashMap::new();
            for w in &emitidas {
                *contagem.entry(w).or_default() += 1;
            }
            for p in ideal {
                prop_assert_eq!(contagem.get(p.id.as_str()).copied().unwrap_or(0), 1, "palavra {} (canal {})", p.id, c);
            }
            let esperadas: Vec<&str> = ideal.iter().map(|p| p.id.as_str()).collect();
            prop_assert_eq!(emitidas, esperadas);
        }
        // nenhum final já emitido some depois de uma queda
        for antes in &sim.instantaneos {
            prop_assert!(sim.finais.starts_with(antes));
        }
        prop_assert_eq!(sim.lacunas, 0);
    }

    #[test]
    fn backoff_respeita_metade_limite_e_teto(
        base in 1u64..5_000,
        fator in 1.0f64..4.0,
        teto_extra in 0u64..60_000,
        tentativa in 0u32..200,
        u in any::<f64>(),
    ) {
        let b = Backoff { base_ms: base, fator, teto_ms: base + teto_extra };
        let limite = b.limite_ms(tentativa);
        let atraso = b.atraso_ms(tentativa, u);
        prop_assert!(limite <= b.teto_ms);
        prop_assert!(limite >= base.min(b.teto_ms));
        prop_assert!(b.limite_ms(tentativa + 1) >= limite);
        prop_assert!(atraso >= limite / 2 && atraso <= limite, "atraso {atraso} fora de [{}, {limite}]", limite / 2);
    }
}
