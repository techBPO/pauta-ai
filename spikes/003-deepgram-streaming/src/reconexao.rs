//! Lógica pura da reconexão: sem rede, sem relógio, testável por inteiro.
//!
//! Três peças:
//!
//! - [`Backoff`]: espera exponencial com "equal jitter" e teto entre tentativas de reconexão.
//! - [`Transmissor`]: fila do áudio produzido. Guarda tudo o que ainda não foi coberto por um
//!   resultado final; numa reconexão, o envio recomeça no primeiro quadro não confirmado. O
//!   áudio produzido enquanto a conexão estava fora entra na mesma fila e sai depois.
//! - [`Montador`]: converte os tempos de cada conexão (o Deepgram recomeça do zero a cada
//!   conexão) para o tempo absoluto do áudio somando o offset da conexão, e emite os finais sem
//!   sobreposição nem duplicata entre conexões.
//!
//! Regra de deduplicação (por canal): a *fronteira* do canal é o fim da última região final
//! recebida (`start + duration` do Deepgram, já em tempo absoluto). O que está antes dela já foi
//! finalizado. Num resultado novo, uma palavra só é aceita se o seu ponto médio cai na fronteira
//! ou depois; o segmento emitido começa em `max(fronteira, start)`. Como o reenvio recomeça no
//! quadro que contém a fronteira (no máximo um quadro antes), uma palavra já emitida reconhecida
//! de novo tem o ponto médio antes da fronteira e sai; uma palavra nova começa depois dela.
//! Com multicanal, cada canal tem a sua fronteira e o reenvio parte da menor delas.

use std::collections::VecDeque;

use serde::Serialize;

/// Tolerância (ms) para considerar que uma região nova pulou áudio depois da fronteira.
pub const TOLERANCIA_LACUNA_MS: i64 = 50;

// ------------------------------------------------------------------------------------ backoff

/// Espera exponencial entre tentativas: limite = `min(teto, base × fator^tentativa)`; a espera
/// sorteada fica em `[limite/2, limite]` ("equal jitter"), o que evita reconexões em rajada sem
/// nunca esperar zero.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Backoff {
    pub base_ms: u64,
    pub fator: f64,
    pub teto_ms: u64,
}

impl Backoff {
    pub fn limite_ms(&self, tentativa: u32) -> u64 {
        let expoente = tentativa.min(1024) as i32;
        let bruto = self.base_ms as f64 * self.fator.max(1.0).powi(expoente);
        if !bruto.is_finite() || bruto >= self.teto_ms as f64 { self.teto_ms } else { bruto.round() as u64 }
    }

    /// `u` é um sorteio em `[0, 1)`; valores fora do intervalo (ou NaN) são presos a ele.
    pub fn atraso_ms(&self, tentativa: u32, u: f64) -> u64 {
        let limite = self.limite_ms(tentativa);
        let u = if u.is_nan() { 0.0 } else { u.clamp(0.0, 1.0) };
        let metade = limite / 2;
        let sorteado = ((limite - metade) as f64 * u).floor() as u64;
        (metade + sorteado).min(limite)
    }
}

// -------------------------------------------------------------------------------- transmissor

/// Um pacote de áudio PCM 16 bits; `inicio` é a posição da primeira amostra (por canal) no áudio
/// inteiro; `amostras` vêm intercaladas quando há mais de um canal.
#[derive(Clone, Debug, PartialEq)]
pub struct Quadro {
    pub inicio: u64,
    pub amostras: Vec<i16>,
}

/// O que uma reconexão vai reenviar.
#[derive(Clone, Copy, Debug, PartialEq)]
pub struct Retomada {
    /// Posição (amostra por canal) onde a nova conexão começa: o tempo zero dela.
    pub offset_amostra: u64,
    pub offset_ms: f64,
    /// Amostras já enviadas na conexão anterior e que vão de novo (não estavam confirmadas).
    pub reenviar_amostras: u64,
    /// Amostras produzidas e nunca enviadas (acumuladas durante a queda).
    pub acumulado_amostras: u64,
}

#[derive(Debug)]
pub struct Transmissor {
    taxa: u32,
    canais: u16,
    pendentes: VecDeque<Quadro>,
    /// índice em `pendentes` do próximo quadro a enviar
    cursor: usize,
    produzido: u64,
    maior_pendencia: u64,
}

impl Transmissor {
    pub fn new(taxa: u32, canais: u16) -> Self {
        assert!(taxa > 0 && canais > 0);
        Self { taxa, canais, pendentes: VecDeque::new(), cursor: 0, produzido: 0, maior_pendencia: 0 }
    }

    pub fn taxa(&self) -> u32 {
        self.taxa
    }

    pub fn canais(&self) -> u16 {
        self.canais
    }

    fn fim(&self, q: &Quadro) -> u64 {
        q.inicio + (q.amostras.len() / self.canais as usize) as u64
    }

    /// Acrescenta o próximo quadro produzido. Os quadros precisam ser contíguos.
    pub fn produzir(&mut self, q: Quadro) {
        assert_eq!(q.inicio, self.produzido, "quadro fora de ordem");
        self.produzido = self.fim(&q);
        self.pendentes.push_back(q);
        self.maior_pendencia = self.maior_pendencia.max(self.pendente_amostras());
    }

    /// Próximo quadro a enviar na conexão atual (avança o cursor).
    pub fn proximo(&mut self) -> Option<&Quadro> {
        let q = self.pendentes.get(self.cursor)?;
        self.cursor += 1;
        Some(q)
    }

    /// Há quadro produzido esperando envio?
    pub fn tem_proximo(&self) -> bool {
        self.cursor < self.pendentes.len()
    }

    pub fn produzido_ate(&self) -> u64 {
        self.produzido
    }

    /// Fim (amostra) do último quadro enviado na conexão atual.
    pub fn enviado_ate(&self) -> u64 {
        match self.cursor {
            0 => self.pendentes.front().map(|q| q.inicio).unwrap_or(self.produzido),
            n => self.fim(&self.pendentes[n - 1]),
        }
    }

    /// Amostras guardadas (não confirmadas), enviadas ou não.
    pub fn pendente_amostras(&self) -> u64 {
        self.pendentes.front().map(|q| self.produzido - q.inicio).unwrap_or(0)
    }

    /// Maior quantidade de amostras que a fila chegou a guardar.
    pub fn maior_pendencia_amostras(&self) -> u64 {
        self.maior_pendencia
    }

    /// Descarta os quadros já enviados que terminam até `ate_ms` (tempo absoluto confirmado por
    /// resultados finais). Nunca descarta quadro que ainda não saiu.
    pub fn confirmar_ms(&mut self, ate_ms: f64) {
        if !ate_ms.is_finite() || ate_ms <= 0.0 {
            return;
        }
        let ate = (ate_ms * self.taxa as f64 / 1000.0).floor() as u64;
        while self.cursor > 0 {
            match self.pendentes.front() {
                Some(q) if self.fim(q) <= ate => {
                    self.pendentes.pop_front();
                    self.cursor -= 1;
                }
                _ => break,
            }
        }
    }

    /// Prepara uma conexão nova: o envio recomeça no primeiro quadro não confirmado.
    pub fn reconectar(&mut self) -> Retomada {
        let enviado = self.enviado_ate();
        let offset = self.pendentes.front().map(|q| q.inicio).unwrap_or(self.produzido);
        self.cursor = 0;
        Retomada {
            offset_amostra: offset,
            offset_ms: offset as f64 * 1000.0 / self.taxa as f64,
            reenviar_amostras: enviado.saturating_sub(offset),
            acumulado_amostras: self.produzido.saturating_sub(enviado),
        }
    }

    /// Offset (ms) que a conexão atual tem como tempo zero.
    pub fn offset_atual_ms(&self) -> f64 {
        let offset = self.pendentes.front().map(|q| q.inicio).unwrap_or(self.produzido);
        offset as f64 * 1000.0 / self.taxa as f64
    }
}

// ----------------------------------------------------------------------------------- montador

/// Palavra como veio do Deepgram (segundos, relativos ao início da conexão).
#[derive(Clone, Debug, PartialEq)]
pub struct PalavraRel {
    pub texto: String,
    pub inicio_s: f64,
    pub fim_s: f64,
    pub falante: Option<u32>,
}

/// Mensagem `Results` já decodificada, com o número da conexão que a recebeu.
#[derive(Clone, Debug, PartialEq)]
pub struct ResultadoRel {
    pub conexao: u32,
    pub canal: usize,
    pub inicio_s: f64,
    pub duracao_s: f64,
    pub is_final: bool,
    pub speech_final: bool,
    pub transcricao: String,
    pub palavras: Vec<PalavraRel>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Palavra {
    pub texto: String,
    pub start_ms: i64,
    pub end_ms: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub falante: Option<u32>,
}

/// Segmento em tempo absoluto do áudio (ms desde o início da amostra).
#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Segmento {
    pub canal: usize,
    pub start_ms: i64,
    pub end_ms: i64,
    #[serde(rename = "final")]
    pub final_: bool,
    pub speech_final: bool,
    pub conexao: u32,
    pub texto: String,
    pub palavras: Vec<Palavra>,
}

#[derive(Clone, Debug, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Lacuna {
    pub canal: usize,
    pub de_ms: i64,
    pub ate_ms: i64,
}

#[derive(Clone, Debug, PartialEq)]
pub enum Evento {
    Parcial(Segmento),
    Final(Segmento),
    /// Final cujas palavras todas já tinham sido emitidas por uma conexão anterior.
    Duplicado {
        canal: usize,
        start_ms: i64,
        end_ms: i64,
        palavras: usize,
    },
    Ignorado(MotivoIgnorado),
}

#[derive(Clone, Copy, Debug, PartialEq)]
pub enum MotivoIgnorado {
    ConexaoAntiga,
    /// Sem palavras novas (silêncio, ou parcial inteiramente antes da fronteira).
    SemPalavras,
    CanalInvalido,
}

#[derive(Debug, Default, Clone, Copy, PartialEq, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct ContagemMontador {
    pub finais: u64,
    pub parciais: u64,
    pub finais_duplicados: u64,
    pub palavras_descartadas: u64,
    pub ignorados: u64,
}

#[derive(Debug)]
pub struct Montador {
    canais: usize,
    conexao: u32,
    offset_ms: f64,
    fronteira: Vec<i64>,
    lacunas: Vec<Lacuna>,
    contagem: ContagemMontador,
}

impl Montador {
    pub fn new(canais: usize) -> Self {
        assert!(canais > 0);
        Self {
            canais,
            conexao: 0,
            offset_ms: 0.0,
            fronteira: vec![0; canais],
            lacunas: Vec::new(),
            contagem: ContagemMontador::default(),
        }
    }

    pub fn conexao(&self) -> u32 {
        self.conexao
    }

    pub fn canais(&self) -> usize {
        self.canais
    }

    pub fn contagem(&self) -> ContagemMontador {
        self.contagem
    }

    /// Abre uma conexão cujo tempo zero corresponde a `offset_ms` do áudio. Resultados com outro
    /// número de conexão passam a ser ignorados.
    pub fn nova_conexao(&mut self, offset_ms: f64) -> u32 {
        self.conexao += 1;
        self.offset_ms = offset_ms;
        self.conexao
    }

    /// Até onde todos os canais estão finalizados (ms absolutos): o ponto de retomada.
    pub fn confirmado_ms(&self) -> f64 {
        self.fronteira.iter().copied().min().unwrap_or(0) as f64
    }

    pub fn fronteira_ms(&self, canal: usize) -> i64 {
        self.fronteira[canal]
    }

    pub fn lacunas(&self) -> &[Lacuna] {
        &self.lacunas
    }

    fn abs_ms(&self, rel_s: f64) -> i64 {
        (self.offset_ms + rel_s * 1000.0).round() as i64
    }

    pub fn processar(&mut self, r: &ResultadoRel) -> Evento {
        if r.conexao != self.conexao {
            self.contagem.ignorados += 1;
            return Evento::Ignorado(MotivoIgnorado::ConexaoAntiga);
        }
        if r.canal >= self.canais {
            self.contagem.ignorados += 1;
            return Evento::Ignorado(MotivoIgnorado::CanalInvalido);
        }
        let c = r.canal;
        let fronteira = self.fronteira[c];
        let ini = self.abs_ms(r.inicio_s);
        let fim = self.abs_ms(r.inicio_s + r.duracao_s).max(ini);

        let todas: Vec<Palavra> = r
            .palavras
            .iter()
            .map(|p| {
                let s = self.abs_ms(p.inicio_s);
                Palavra {
                    texto: p.texto.clone(),
                    start_ms: s,
                    end_ms: self.abs_ms(p.fim_s).max(s),
                    falante: p.falante,
                }
            })
            .collect();
        let total = todas.len();
        // ponto médio na fronteira ou depois: (s + e) / 2 >= fronteira
        let novas: Vec<Palavra> =
            todas.into_iter().filter(|p| p.start_ms + p.end_ms >= 2 * fronteira).collect();
        let descartadas = total - novas.len();

        if r.is_final {
            if ini > fronteira + TOLERANCIA_LACUNA_MS {
                self.lacunas.push(Lacuna { canal: c, de_ms: fronteira, ate_ms: ini });
            }
            let fim_palavras = novas.last().map(|p| p.end_ms).unwrap_or(fim);
            let start = fronteira.max(ini);
            let end = fim.max(fim_palavras).max(start);
            self.fronteira[c] = fronteira.max(end);
            self.contagem.palavras_descartadas += descartadas as u64;

            if novas.is_empty() {
                if total > 0 || !r.transcricao.trim().is_empty() {
                    self.contagem.finais_duplicados += 1;
                    return Evento::Duplicado { canal: c, start_ms: ini, end_ms: fim, palavras: total };
                }
                self.contagem.ignorados += 1;
                return Evento::Ignorado(MotivoIgnorado::SemPalavras);
            }
            let texto = if descartadas == 0 && !r.transcricao.is_empty() {
                r.transcricao.clone()
            } else {
                novas.iter().map(|p| p.texto.as_str()).collect::<Vec<_>>().join(" ")
            };
            self.contagem.finais += 1;
            Evento::Final(Segmento {
                canal: c,
                start_ms: start,
                end_ms: end,
                final_: true,
                speech_final: r.speech_final,
                conexao: r.conexao,
                texto,
                palavras: novas,
            })
        } else {
            if novas.is_empty() && (total > 0 || fim <= fronteira) {
                self.contagem.ignorados += 1;
                return Evento::Ignorado(MotivoIgnorado::SemPalavras);
            }
            let texto = if descartadas == 0 {
                r.transcricao.clone()
            } else {
                novas.iter().map(|p| p.texto.as_str()).collect::<Vec<_>>().join(" ")
            };
            let start = fronteira.max(ini);
            self.contagem.parciais += 1;
            Evento::Parcial(Segmento {
                canal: c,
                start_ms: start,
                end_ms: fim.max(start),
                final_: false,
                speech_final: false,
                conexao: r.conexao,
                texto,
                palavras: novas,
            })
        }
    }
}
