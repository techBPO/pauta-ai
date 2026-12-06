//! Servidor WebSocket local que imita o `/v1/listen` do Deepgram, para provar o fluxo de
//! reconexão ponta a ponta sem conta, sem chave e sem rede externa.
//!
//! Não reconhece fala. Detecta "palavras" por energia (blocos de 10 ms acima de um limiar,
//! separadas por ≥ 60 ms de silêncio) e as nomeia pelo nível de pico (o áudio sintético de
//! [`crate::audio::sintetico`] codifica o nível na amplitude). Responde no formato documentado:
//! `Results` com `start`/`duration` relativos ao início da conexão (recomeçando do zero a cada
//! conexão, como o Deepgram), `is_final`/`speech_final`, `channel_index = [canal, total]`,
//! palavras com `speaker` quando `diarize_model` (ou o antigo `diarize=true`) vem na query; `Metadata` ao receber `CloseStream`.
//!
//! Para testar a reconexão, derruba a conexão (sem frame de fechamento) depois de receber uma
//! quantidade configurada de áudio.

use std::net::SocketAddr;
use std::sync::{Arc, Mutex};
use std::time::Duration;

use futures_util::{SinkExt, StreamExt};
use serde_json::json;
use tokio::net::TcpListener;
use tokio_tungstenite::tungstenite::Message;
use tokio_tungstenite::tungstenite::handshake::server::{Request, Response};

const BLOCO_MS: u64 = 10;
const LIMIAR: i32 = 1000;
const SILENCIO_FIM_PALAVRA_BLOCOS: u64 = 6;
const INTERVALO_INTERINO_MS: u64 = 500;
const FINAL_VAZIO_APOS_MS: u64 = 5000;

#[derive(Clone, Debug, Default)]
pub struct ConfigServidor {
    /// `quedas[i]` = ms de áudio que a conexão `i` (0, 1, …) recebe antes de cair.
    pub quedas_ms: Vec<u64>,
}

#[derive(Clone, Debug, Default)]
pub struct EstatisticasServidor {
    pub conexoes: u32,
    pub quedas_provocadas: u32,
    pub close_stream_recebidos: u32,
    pub keepalives: u32,
    /// Alguma conexão trouxe cabeçalho `Authorization`? (no modo simulado não deveria)
    pub autorizacao_vista: bool,
    pub queries: Vec<String>,
    pub audio_recebido_ms: Vec<u64>,
}

pub struct ServidorSimulado {
    pub endereco: SocketAddr,
    pub estatisticas: Arc<Mutex<EstatisticasServidor>>,
}

impl ServidorSimulado {
    pub async fn iniciar(cfg: ConfigServidor) -> anyhow::Result<Self> {
        let ouvinte = TcpListener::bind("127.0.0.1:0").await?;
        let endereco = ouvinte.local_addr()?;
        let estatisticas = Arc::new(Mutex::new(EstatisticasServidor::default()));
        let est = estatisticas.clone();
        tokio::spawn(async move {
            let mut indice = 0u32;
            while let Ok((tcp, _)) = ouvinte.accept().await {
                let queda = cfg.quedas_ms.get(indice as usize).copied();
                indice += 1;
                let est = est.clone();
                tokio::spawn(async move {
                    let _ = atender(tcp, queda, est).await;
                });
            }
        });
        Ok(Self { endereco, estatisticas })
    }

    pub fn url_base(&self) -> String {
        format!("ws://{}/v1/listen", self.endereco)
    }
}

#[derive(Clone, Debug)]
struct Consulta {
    taxa: u32,
    canais: usize,
    multicanal: bool,
    diarizar: bool,
    interinos: bool,
    endpointing_ms: u64,
}

fn ler_consulta(query: &str) -> Consulta {
    let mut c = Consulta {
        taxa: 16_000,
        canais: 1,
        multicanal: false,
        diarizar: false,
        interinos: false,
        endpointing_ms: 10,
    };
    for par in query.split('&') {
        let (k, v) = par.split_once('=').unwrap_or((par, ""));
        match k {
            "sample_rate" => c.taxa = v.parse().unwrap_or(16_000),
            "channels" => c.canais = v.parse().unwrap_or(1).max(1),
            "multichannel" => c.multicanal = v == "true",
            "diarize" => c.diarizar = v == "true",
            "diarize_model" => c.diarizar = !v.is_empty(),
            "interim_results" => c.interinos = v == "true",
            "endpointing" => c.endpointing_ms = v.parse().unwrap_or(10),
            _ => {}
        }
    }
    c
}

#[derive(Clone, Debug)]
struct PalavraSim {
    ini_ms: u64,
    fim_ms: u64,
    nivel: u32,
}

/// Detector de um canal. Tempos em ms relativos ao início da conexão.
#[derive(Debug, Default)]
struct Canal {
    resto: Vec<i16>,
    blocos: u64,
    em_palavra: Option<(u64, i64, u64)>, // (bloco inicial, soma dos picos, blocos)
    silencio: u64,
    ultimo_voz_fim_ms: u64,
    concluidas: Vec<PalavraSim>,
    inicio_regiao_ms: u64,
    ultimo_interino_ms: u64,
}

fn nivel_do_pico(pico_medio: f64) -> u32 {
    (((pico_medio - 3000.0) / 1000.0).round().max(0.0)) as u32
}

impl Canal {
    fn agora_ms(&self) -> u64 {
        self.blocos * BLOCO_MS
    }

    fn fechar_palavra(&mut self) {
        if let Some((b0, soma, n)) = self.em_palavra.take() {
            self.concluidas.push(PalavraSim {
                ini_ms: b0 * BLOCO_MS,
                fim_ms: self.ultimo_voz_fim_ms,
                nivel: nivel_do_pico(soma as f64 / n as f64),
            });
        }
    }

    /// Processa amostras mono; devolve os resultados a enviar.
    fn alimentar(&mut self, amostras: &[i16], c: &Consulta, canal: usize, total: usize) -> Vec<String> {
        let por_bloco = (c.taxa as u64 * BLOCO_MS / 1000) as usize;
        self.resto.extend_from_slice(amostras);
        let mut saida = Vec::new();
        while self.resto.len() >= por_bloco {
            let bloco: Vec<i16> = self.resto.drain(..por_bloco).collect();
            let pico = bloco.iter().map(|&s| (s as i32).abs()).max().unwrap_or(0);
            let b = self.blocos;
            self.blocos += 1;
            if pico >= LIMIAR {
                self.silencio = 0;
                self.ultimo_voz_fim_ms = self.blocos * BLOCO_MS;
                match &mut self.em_palavra {
                    Some((_, soma, n)) => {
                        *soma += pico as i64;
                        *n += 1;
                    }
                    None => self.em_palavra = Some((b, pico as i64, 1)),
                }
            } else {
                self.silencio += 1;
                if self.silencio >= SILENCIO_FIM_PALAVRA_BLOCOS {
                    self.fechar_palavra();
                }
            }
            let agora = self.agora_ms();
            let ocioso = self.em_palavra.is_none();
            if ocioso && !self.concluidas.is_empty() && self.silencio * BLOCO_MS >= c.endpointing_ms.max(60) {
                saida.push(self.final_(c, canal, total, true, false));
            } else if ocioso
                && self.concluidas.is_empty()
                && agora - self.inicio_regiao_ms >= FINAL_VAZIO_APOS_MS
            {
                saida.push(self.final_(c, canal, total, false, false));
            } else if c.interinos
                && (!self.concluidas.is_empty() || self.em_palavra.is_some())
                && agora - self.ultimo_interino_ms >= INTERVALO_INTERINO_MS
            {
                self.ultimo_interino_ms = agora;
                let mut palavras = self.concluidas.clone();
                if let Some((b0, soma, n)) = self.em_palavra {
                    palavras.push(PalavraSim {
                        ini_ms: b0 * BLOCO_MS,
                        fim_ms: self.ultimo_voz_fim_ms,
                        nivel: nivel_do_pico(soma as f64 / n as f64),
                    });
                }
                saida.push(results(
                    c,
                    canal,
                    total,
                    self.inicio_regiao_ms,
                    agora,
                    false,
                    false,
                    false,
                    &palavras,
                ));
            }
        }
        saida
    }

    fn final_(
        &mut self,
        c: &Consulta,
        canal: usize,
        total: usize,
        speech_final: bool,
        from_finalize: bool,
    ) -> String {
        let agora = self.agora_ms();
        let palavras = std::mem::take(&mut self.concluidas);
        let r = results(
            c,
            canal,
            total,
            self.inicio_regiao_ms,
            agora,
            true,
            speech_final,
            from_finalize,
            &palavras,
        );
        self.inicio_regiao_ms = agora;
        self.ultimo_interino_ms = agora;
        r
    }

    /// Finalize/CloseStream: fecha a palavra em andamento e finaliza o que restou.
    fn esvaziar(&mut self, c: &Consulta, canal: usize, total: usize) -> Option<String> {
        self.fechar_palavra();
        if self.agora_ms() > self.inicio_regiao_ms || !self.concluidas.is_empty() {
            Some(self.final_(c, canal, total, true, true))
        } else {
            None
        }
    }
}

#[allow(clippy::too_many_arguments)]
fn results(
    c: &Consulta,
    canal: usize,
    total: usize,
    ini_ms: u64,
    fim_ms: u64,
    is_final: bool,
    speech_final: bool,
    from_finalize: bool,
    palavras: &[PalavraSim],
) -> String {
    let words: Vec<_> = palavras
        .iter()
        .map(|p| {
            let mut w = json!({
                "word": format!("nivel{}", p.nivel),
                "start": p.ini_ms as f64 / 1000.0,
                "end": p.fim_ms as f64 / 1000.0,
                "confidence": 0.99,
                "punctuated_word": format!("nivel{}", p.nivel),
            });
            if c.diarizar {
                w["speaker"] = json!(p.nivel % 2);
            }
            w
        })
        .collect();
    let transcricao = palavras.iter().map(|p| format!("nivel{}", p.nivel)).collect::<Vec<_>>().join(" ");
    json!({
        "type": "Results",
        "channel_index": [canal, total],
        "duration": (fim_ms - ini_ms) as f64 / 1000.0,
        "start": ini_ms as f64 / 1000.0,
        "is_final": is_final,
        "speech_final": speech_final,
        "from_finalize": from_finalize,
        "channel": { "alternatives": [ { "transcript": transcricao, "confidence": 0.99, "words": words } ] },
        "metadata": { "request_id": "simulado" }
    })
    .to_string()
}

async fn atender(
    tcp: tokio::net::TcpStream,
    queda_ms: Option<u64>,
    est: Arc<Mutex<EstatisticasServidor>>,
) -> anyhow::Result<()> {
    let mut query = String::new();
    let mut autorizacao = false;
    let ws = tokio_tungstenite::accept_hdr_async(tcp, |req: &Request, resp: Response| {
        query = req.uri().query().unwrap_or("").to_string();
        autorizacao = req.headers().contains_key("authorization");
        Ok(resp)
    })
    .await?;
    let c = ler_consulta(&query);
    {
        let mut e = est.lock().unwrap();
        e.conexoes += 1;
        e.autorizacao_vista |= autorizacao;
        e.queries.push(query.clone());
    }
    let (mut tx, mut rx) = ws.split();
    let n_saida = if c.multicanal { c.canais } else { 1 };
    let mut canais: Vec<Canal> = (0..n_saida).map(|_| Canal::default()).collect();
    let mut recebido_amostras: u64 = 0;
    let bytes_por_amostra = 2 * c.canais as u64;

    loop {
        let msg = match tokio::time::timeout(Duration::from_secs(10), rx.next()).await {
            Err(_) => {
                // como o Deepgram: 10 s sem áudio nem KeepAlive → fecha com NET-0001
                let _ = tx
                    .send(Message::Close(Some(tokio_tungstenite::tungstenite::protocol::CloseFrame {
                        code: 1011.into(),
                        reason: "NET-0001".into(),
                    })))
                    .await;
                break;
            }
            Ok(None) | Ok(Some(Err(_))) => break,
            Ok(Some(Ok(m))) => m,
        };
        match msg {
            Message::Binary(dados) => {
                let amostras: Vec<i16> =
                    dados.as_chunks::<2>().0.iter().map(|b| i16::from_le_bytes(*b)).collect();
                recebido_amostras += dados.len() as u64 / bytes_por_amostra;
                let mut saida = Vec::new();
                if c.multicanal {
                    for (k, canal) in canais.iter_mut().enumerate() {
                        let mono: Vec<i16> = amostras.iter().skip(k).step_by(c.canais).copied().collect();
                        saida.extend(canal.alimentar(&mono, &c, k, n_saida));
                    }
                } else {
                    let mono: Vec<i16> = amostras
                        .chunks(c.canais)
                        .map(|f| (f.iter().map(|&s| s as i32).sum::<i32>() / c.canais as i32) as i16)
                        .collect();
                    saida.extend(canais[0].alimentar(&mono, &c, 0, 1));
                }
                for s in saida {
                    tx.send(Message::Text(s.into())).await?;
                }
                let recebido_ms = recebido_amostras * 1000 / c.taxa as u64;
                if let Some(q) = queda_ms
                    && recebido_ms >= q
                {
                    let mut e = est.lock().unwrap();
                    e.quedas_provocadas += 1;
                    e.audio_recebido_ms.push(recebido_ms);
                    // queda abrupta: solta o socket sem frame de fechamento
                    return Ok(());
                }
            }
            Message::Text(t) => {
                let tipo = serde_json::from_str::<serde_json::Value>(&t)
                    .ok()
                    .and_then(|v| v.get("type").and_then(|x| x.as_str()).map(str::to_owned))
                    .unwrap_or_default();
                match tipo.as_str() {
                    "KeepAlive" => est.lock().unwrap().keepalives += 1,
                    "Finalize" => {
                        for (k, canal) in canais.iter_mut().enumerate() {
                            if let Some(s) = canal.esvaziar(&c, k, n_saida) {
                                tx.send(Message::Text(s.into())).await?;
                            }
                        }
                    }
                    "CloseStream" => {
                        est.lock().unwrap().close_stream_recebidos += 1;
                        for (k, canal) in canais.iter_mut().enumerate() {
                            if let Some(s) = canal.esvaziar(&c, k, n_saida) {
                                tx.send(Message::Text(s.into())).await?;
                            }
                        }
                        let duracao = recebido_amostras as f64 / c.taxa as f64;
                        let meta = json!({
                            "type": "Metadata", "transaction_key": "deprecated", "request_id": "simulado",
                            "sha256": "", "created": "", "duration": duracao, "channels": c.canais
                        });
                        tx.send(Message::Text(meta.to_string().into())).await?;
                        tx.send(Message::Close(None)).await?;
                        est.lock().unwrap().audio_recebido_ms.push(recebido_amostras * 1000 / c.taxa as u64);
                        break;
                    }
                    _ => {
                        // como o Deepgram: comando desconhecido → 1008 DATA-0000
                        let _ = tx
                            .send(Message::Close(Some(
                                tokio_tungstenite::tungstenite::protocol::CloseFrame {
                                    code: 1008.into(),
                                    reason: "DATA-0000".into(),
                                },
                            )))
                            .await;
                        break;
                    }
                }
            }
            Message::Close(_) => break,
            _ => {}
        }
    }
    Ok(())
}
