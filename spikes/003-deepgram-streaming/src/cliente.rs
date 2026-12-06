//! Cliente WebSocket: transmite o áudio no ritmo do relógio, coleta parciais e finais, derruba
//! e reconecta com backoff, e fecha com `CloseStream`.
//!
//! A chave nunca é registrada: o tipo [`Chave`] esconde o valor no `Debug`, o cabeçalho é
//! marcado como sensível e nenhuma mensagem de erro inclui a requisição. O texto transcrito
//! nunca entra no log de eventos (INV-12): `saida_eventos` guarda só métricas (tempos, canal,
//! final, contagem de palavras). O texto só é gravado em `saida_transcricao`, um artefato de
//! avaliação pedido explicitamente (`--salvar-transcricao`) e para apagar depois. No terminal
//! saem só métricas, a não ser com `mostrar_inicio`, que mostra os primeiros caracteres de cada
//! final.

use std::collections::BTreeMap;
use std::fs::File;
use std::io::{BufWriter, Write};
use std::path::PathBuf;
use std::time::{Duration, Instant};

use anyhow::{Context, bail};
use futures_util::{SinkExt, StreamExt};
use serde::Serialize;
use tokio::net::TcpStream;
use tokio::time::{sleep_until, timeout};
use tokio_tungstenite::tungstenite::client::IntoClientRequest;
use tokio_tungstenite::tungstenite::http::HeaderValue;
use tokio_tungstenite::tungstenite::{self, Message};
use tokio_tungstenite::{MaybeTlsStream, WebSocketStream};

use crate::audio::Audio;
use crate::protocolo::{CLOSE_STREAM, KEEPALIVE, MensagemServidor};
use crate::reconexao::{Backoff, ContagemMontador, Evento, Lacuna, Montador, Segmento, Transmissor};

type Ws = WebSocketStream<MaybeTlsStream<TcpStream>>;

/// Chave da API. O `Debug` nunca mostra o valor.
#[derive(Clone)]
pub struct Chave(String);

impl Chave {
    pub fn new(valor: String) -> Self {
        Self(valor)
    }
}

impl std::fmt::Debug for Chave {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("Chave(***)")
    }
}

#[derive(Clone, Debug)]
pub struct ConfigCliente {
    /// URL completa com a query (`wss://…/v1/listen?model=…`).
    pub url: String,
    pub chave: Option<Chave>,
    pub canais_resultado: usize,
    pub quadro_ms: u32,
    /// 1,0 = tempo real. Acima disso só no modo simulado.
    pub velocidade: f64,
    /// Ritmo máximo (× tempo real) para mandar o áudio acumulado depois de uma reconexão.
    pub ritmo_recuperacao: f64,
    /// Posições do áudio (ms) em que o próprio cliente derruba a conexão.
    pub derrubar_em_ms: Vec<u64>,
    pub backoff: Backoff,
    pub max_tentativas: u32,
    pub keepalive_ms: u64,
    pub espera_fechamento_ms: u64,
    pub mostrar_inicio: Option<usize>,
    /// Log de eventos: só métricas, nunca texto.
    pub saida_eventos: Option<PathBuf>,
    /// Transcrição (texto dos finais), só quando pedida; artefato de avaliação.
    pub saida_transcricao: Option<PathBuf>,
    /// Semente do jitter (para reprodutibilidade nos testes).
    pub semente_jitter: u64,
}

impl ConfigCliente {
    pub fn new(url: String, canais_resultado: usize) -> Self {
        Self {
            url,
            chave: None,
            canais_resultado,
            quadro_ms: 50,
            velocidade: 1.0,
            ritmo_recuperacao: 1.2,
            derrubar_em_ms: Vec::new(),
            backoff: Backoff { base_ms: 500, fator: 2.0, teto_ms: 10_000 },
            max_tentativas: 8,
            keepalive_ms: 5_000,
            espera_fechamento_ms: 15_000,
            mostrar_inicio: None,
            saida_eventos: None,
            saida_transcricao: None,
            semente_jitter: 0x5eed,
        }
    }
}

#[derive(Clone, Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Queda {
    pub numero: u32,
    pub motivo: String,
    /// Posição do relógio do áudio (ms) no momento da queda.
    pub posicao_audio_ms: f64,
    /// Até onde tudo estava finalizado (ms) no momento da queda.
    pub confirmado_ms: f64,
    pub tentativas: u32,
    /// Tempo de parede entre a queda e a conexão nova aberta.
    pub sem_conexao_ms: u64,
    /// Áudio que já tinha ido e foi de novo (não estava confirmado).
    pub reenviado_ms: f64,
    /// Áudio produzido durante a queda e mandado depois.
    pub acumulado_ms: f64,
    /// Tempo de parede, depois de reconectar, até zerar o atraso acumulado.
    pub recuperacao_ms: Option<u64>,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Latencias {
    pub amostras: usize,
    pub media_ms: f64,
    pub p50_ms: f64,
    pub p95_ms: f64,
    pub max_ms: f64,
}

impl Latencias {
    fn de(v: &mut [f64]) -> Self {
        if v.is_empty() {
            return Self::default();
        }
        v.sort_by(|a, b| a.total_cmp(b));
        let q = |p: f64| v[((v.len() - 1) as f64 * p).round() as usize];
        Self {
            amostras: v.len(),
            media_ms: v.iter().sum::<f64>() / v.len() as f64,
            p50_ms: q(0.5),
            p95_ms: q(0.95),
            max_ms: *v.last().unwrap(),
        }
    }
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct EstatCanal {
    pub finais_recebidos: u64,
    pub finais_vazios: u64,
    /// Maior avanço da fronteira num único final (ms de áudio).
    pub maior_salto_fronteira_ms: i64,
    /// Maior distância entre o relógio do áudio e a fronteira do canal (ms).
    pub maior_atraso_fronteira_ms: f64,
}

#[derive(Clone, Debug, Default, Serialize)]
#[serde(rename_all = "camelCase")]
pub struct Relatorio {
    pub audio_ms: f64,
    pub canais_resultado: usize,
    pub conexoes: u32,
    pub quedas: Vec<Queda>,
    pub contagem: ContagemMontador,
    pub lacunas: Vec<Lacuna>,
    /// Finais fora de ordem ou sobrepostos no mesmo canal (INV-02); precisa ser 0.
    pub violacoes_inv02: u64,
    /// Latência do final: relógio do áudio na chegada − `endMs` do segmento.
    pub latencia_final: Latencias,
    /// Latência do parcial: relógio do áudio na chegada − `endMs` do parcial.
    pub latencia_parcial: Latencias,
    /// Por canal de resultado: finais recebidos (com e sem palavras) e quanto a fronteira de
    /// confirmação ficou atrás do áudio (o que mostra um canal calado segurando o reenvio).
    pub canais: Vec<EstatCanal>,
    /// Maior quantidade de áudio guardada para reenvio (não confirmada) ao mesmo tempo.
    pub maior_pendencia_ms: f64,
    pub palavras_por_falante: BTreeMap<String, u64>,
    pub metadata_recebidos: u32,
    pub utterance_end: u32,
    pub speech_started: u32,
    pub mensagens_desconhecidas: u32,
    pub request_ids: Vec<String>,
    pub erros: Vec<String>,
    pub duracao_parede_ms: u64,
    #[serde(skip)]
    pub finais: Vec<Segmento>,
}

enum FimConexao {
    Concluida,
    Caiu(String),
}

/// Erro de handshake que não adianta repetir (parâmetro inválido, chave recusada, sem saldo).
#[derive(Debug)]
struct ErroDefinitivo(String);
impl std::fmt::Display for ErroDefinitivo {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str(&self.0)
    }
}
impl std::error::Error for ErroDefinitivo {}

async fn conectar(cfg: &ConfigCliente) -> anyhow::Result<(Ws, Option<String>)> {
    let mut req = cfg.url.as_str().into_client_request().context("URL inválida")?;
    if let Some(Chave(valor)) = &cfg.chave {
        let mut v = HeaderValue::from_str(&format!("Token {valor}"))
            .map_err(|_| anyhow::anyhow!("chave com caracteres inválidos"))?;
        v.set_sensitive(true);
        req.headers_mut().insert("authorization", v);
    }
    match timeout(Duration::from_secs(10), tokio_tungstenite::connect_async(req)).await {
        Err(_) => bail!("tempo esgotado no handshake (10 s)"),
        Ok(Ok((ws, resp))) => {
            let id = resp.headers().get("dg-request-id").and_then(|v| v.to_str().ok()).map(str::to_owned);
            Ok((ws, id))
        }
        Ok(Err(tungstenite::Error::Http(resp))) => {
            let status = resp.status().as_u16();
            let cab =
                |n: &str| resp.headers().get(n).and_then(|v| v.to_str().ok()).unwrap_or("-").to_string();
            let msg = format!(
                "HTTP {status} no handshake; dg-error={}; dg-request-id={}",
                cab("dg-error"),
                cab("dg-request-id")
            );
            if matches!(status, 400..=404) { Err(ErroDefinitivo(msg).into()) } else { bail!(msg) }
        }
        Ok(Err(e)) => bail!("falha ao conectar: {e}"),
    }
}

struct Rng(u64);
impl Rng {
    fn u(&mut self) -> f64 {
        self.0 ^= self.0 << 13;
        self.0 ^= self.0 >> 7;
        self.0 ^= self.0 << 17;
        (self.0 >> 11) as f64 / (1u64 << 53) as f64
    }
}

fn bytes_le(amostras: &[i16]) -> Vec<u8> {
    amostras.iter().flat_map(|s| s.to_le_bytes()).collect()
}

/// Linha do log de eventos: só métricas. Não tem campo de texto por construção.
#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct LinhaEvento {
    tipo: &'static str,
    canal: usize,
    start_ms: i64,
    end_ms: i64,
    #[serde(rename = "final")]
    final_: bool,
    speech_final: bool,
    conexao: u32,
    /// Contagem de palavras, não as palavras.
    palavras: usize,
}

impl LinhaEvento {
    fn de(tipo: &'static str, s: &Segmento) -> Self {
        Self {
            tipo,
            canal: s.canal,
            start_ms: s.start_ms,
            end_ms: s.end_ms,
            final_: s.final_,
            speech_final: s.speech_final,
            conexao: s.conexao,
            palavras: s.palavras.len(),
        }
    }
}

/// Linha do log de eventos para um evento do montador (`None` = não vai para o log). Só
/// métricas: [`LinhaEvento`] não tem campo de texto, e as palavras viram contagem (INV-12).
pub fn linha_evento(ev: &Evento, conexao: u32) -> Option<String> {
    let l = match ev {
        Evento::Final(s) => LinhaEvento::de("final", s),
        Evento::Parcial(s) => LinhaEvento::de("parcial", s),
        Evento::Duplicado { canal, start_ms, end_ms, palavras } => LinhaEvento {
            tipo: "duplicado",
            canal: *canal,
            start_ms: *start_ms,
            end_ms: *end_ms,
            final_: true,
            speech_final: false,
            conexao,
            palavras: *palavras,
        },
        Evento::Ignorado(_) => return None,
    };
    serde_json::to_string(&l).ok()
}

fn gravar_texto(w: &mut Option<BufWriter<File>>, linha: Option<String>) -> anyhow::Result<()> {
    if let (Some(w), Some(l)) = (w.as_mut(), linha) {
        w.write_all(l.as_bytes())?;
        w.write_all(
            b"
",
        )?;
    }
    Ok(())
}

fn criar_saida(caminho: &Option<PathBuf>) -> anyhow::Result<Option<BufWriter<File>>> {
    match caminho {
        Some(p) => {
            if let Some(d) = p.parent() {
                std::fs::create_dir_all(d)?;
            }
            Ok(Some(BufWriter::new(File::create(p).with_context(|| format!("criando {}", p.display()))?)))
        }
        None => Ok(None),
    }
}

fn gravar_linha<T: Serialize>(w: &mut Option<BufWriter<File>>, linha: &T) -> anyhow::Result<()> {
    if let Some(w) = w.as_mut() {
        serde_json::to_writer(&mut *w, linha)?;
        w.write_all(b"\n")?;
    }
    Ok(())
}

pub async fn executar(cfg: ConfigCliente, audio: Audio) -> anyhow::Result<Relatorio> {
    let parede = Instant::now();
    let mut rel = Relatorio {
        audio_ms: audio.duracao_ms(),
        canais_resultado: cfg.canais_resultado,
        ..Default::default()
    };
    let mut eventos = criar_saida(&cfg.saida_eventos)?;
    let mut transcricao = criar_saida(&cfg.saida_transcricao)?;
    let taxa = audio.taxa as f64;
    let mut fonte = audio.quadros(cfg.quadro_ms);
    let mut t = Transmissor::new(audio.taxa, audio.canais);
    let mut m = Montador::new(cfg.canais_resultado);
    let mut derrubar: Vec<u64> = cfg.derrubar_em_ms.clone();
    derrubar.sort_unstable();
    derrubar.reverse(); // pop() devolve o próximo
    let mut rng = Rng(cfg.semente_jitter | 1);
    let mut latencias: Vec<f64> = Vec::new();
    let mut latencias_parcial: Vec<f64> = Vec::new();
    rel.canais = vec![EstatCanal::default(); cfg.canais_resultado];
    let mut ultimo_fim_final: Vec<i64> = vec![i64::MIN; cfg.canais_resultado];
    let mut queda_aberta: Option<(Instant, Queda)> = None;
    let mut primeira = true;
    let ritmo = cfg.velocidade * cfg.ritmo_recuperacao;

    // relógio do áudio: quanto do áudio já "aconteceu" (ms)
    let inicio = Instant::now();
    let relogio_ms = |agora: Instant| agora.duration_since(inicio).as_secs_f64() * 1000.0 * cfg.velocidade;
    let quando_ms = |ms: f64| inicio + Duration::from_secs_f64((ms / cfg.velocidade / 1000.0).max(0.0));

    macro_rules! produzir {
        () => {{
            let agora_ms = relogio_ms(Instant::now());
            while let Some(q) = fonte.front() {
                let fim_ms =
                    (q.inicio + (q.amostras.len() / audio.canais as usize) as u64) as f64 * 1000.0 / taxa;
                if fim_ms > agora_ms {
                    break;
                }
                t.produzir(fonte.pop_front().unwrap());
            }
        }};
    }

    'conexoes: loop {
        // ---------------------------------------------------------------- conectar
        let mut tentativas = 0u32;
        let (ws, request_id) = loop {
            produzir!();
            if tentativas > 0 || !primeira {
                let espera = cfg.backoff.atraso_ms(tentativas, rng.u());
                tokio::time::sleep(Duration::from_millis(espera)).await;
                produzir!();
            }
            tentativas += 1;
            match conectar(&cfg).await {
                Ok(ok) => break ok,
                Err(e) => {
                    let definitivo = e.downcast_ref::<ErroDefinitivo>().is_some();
                    eprintln!("conexão: tentativa {tentativas} falhou: {e}");
                    rel.erros.push(format!("{e}"));
                    if definitivo || tentativas >= cfg.max_tentativas {
                        rel.duracao_parede_ms = parede.elapsed().as_millis() as u64;
                        bail!("desisti de conectar depois de {tentativas} tentativa(s): {e}");
                    }
                }
            }
        };
        if let Some(id) = request_id {
            rel.request_ids.push(id);
        }
        rel.conexoes += 1;
        produzir!();
        let mut recuperando: Option<(usize, Instant)> = None;
        if primeira {
            primeira = false;
        } else {
            let r = t.reconectar();
            if let Some((desde, mut q)) = queda_aberta.take() {
                q.tentativas = tentativas;
                q.sem_conexao_ms = desde.elapsed().as_millis() as u64;
                q.reenviado_ms = r.reenviar_amostras as f64 * 1000.0 / taxa;
                q.acumulado_ms = r.acumulado_amostras as f64 * 1000.0 / taxa;
                eprintln!(
                    "reconectado (queda {}): {} tentativa(s), {} ms sem conexão, reenviando {:.0} ms + {:.0} ms acumulados",
                    q.numero, q.tentativas, q.sem_conexao_ms, q.reenviado_ms, q.acumulado_ms
                );
                rel.quedas.push(q);
                recuperando = Some((rel.quedas.len() - 1, Instant::now()));
            }
        }
        let conexao = m.nova_conexao(t.offset_atual_ms());
        let (mut tx, mut rx) = ws.split();
        let inicio_conexao = Instant::now();
        let mut enviado_conexao_ms = 0.0f64;
        let mut ultimo_envio = Instant::now();
        let mut close_enviado: Option<Instant> = None;

        // --------------------------------------------------------------- transmitir
        let fim: FimConexao = loop {
            produzir!();
            let agora = Instant::now();
            if let Some((i, desde)) = recuperando
                && !t.tem_proximo()
            {
                rel.quedas[i].recuperacao_ms = Some(desde.elapsed().as_millis() as u64);
                recuperando = None;
            }
            if let Some(&pos) = derrubar.last()
                && relogio_ms(agora) >= pos as f64
            {
                derrubar.pop();
                break FimConexao::Caiu(format!("cliente (--derrubar-em {pos} ms)"));
            }
            if fonte.is_empty() && !t.tem_proximo() && close_enviado.is_none() {
                tx.send(Message::Text(CLOSE_STREAM.into())).await.ok();
                close_enviado = Some(agora);
            }
            if let Some(desde) = close_enviado
                && agora.duration_since(desde).as_millis() as u64 > cfg.espera_fechamento_ms
            {
                rel.erros.push("servidor não fechou depois do CloseStream; encerrando".into());
                break FimConexao::Concluida;
            }

            // próximo instante em que há algo a fazer
            let envio_em = t
                .tem_proximo()
                .then(|| inicio_conexao + Duration::from_secs_f64(enviado_conexao_ms / ritmo / 1000.0));
            let producao_em = fonte.front().map(|q| {
                quando_ms(
                    (q.inicio + (q.amostras.len() / audio.canais as usize) as u64) as f64 * 1000.0 / taxa,
                )
            });
            let queda_em = derrubar.last().map(|&p| quando_ms(p as f64));
            let keepalive_em = ultimo_envio + Duration::from_millis(cfg.keepalive_ms);
            let mut acordar = keepalive_em;
            for x in [envio_em, producao_em, queda_em].into_iter().flatten() {
                acordar = acordar.min(x);
            }
            if let Some(desde) = close_enviado {
                acordar = acordar.min(desde + Duration::from_millis(cfg.espera_fechamento_ms + 1));
            }

            tokio::select! {
                msg = rx.next() => match msg {
                    Some(Ok(Message::Text(txt))) => {
                        let agora_ms = relogio_ms(Instant::now());
                        match serde_json::from_str::<MensagemServidor>(&txt) {
                            Ok(MensagemServidor::Results(r)) => {
                                let rr = r.para_resultado(conexao);
                                let fronteira_antes = (rr.canal < cfg.canais_resultado).then(|| m.fronteira_ms(rr.canal));
                                let ev = m.processar(&rr);
                                if let Some(antes) = fronteira_antes {
                                    let ec = &mut rel.canais[rr.canal];
                                    if rr.is_final && rr.conexao == m.conexao() {
                                        ec.finais_recebidos += 1;
                                        if rr.palavras.is_empty() {
                                            ec.finais_vazios += 1;
                                        }
                                        ec.maior_salto_fronteira_ms = ec.maior_salto_fronteira_ms.max(m.fronteira_ms(rr.canal) - antes);
                                    }
                                    ec.maior_atraso_fronteira_ms = ec.maior_atraso_fronteira_ms.max(agora_ms - m.fronteira_ms(rr.canal) as f64);
                                }
                                match &ev {
                                    Evento::Final(s) => {
                                        if s.start_ms > s.end_ms || s.start_ms < ultimo_fim_final[s.canal] {
                                            rel.violacoes_inv02 += 1;
                                        }
                                        ultimo_fim_final[s.canal] = s.end_ms;
                                        latencias.push(agora_ms - s.end_ms as f64);
                                        for p in &s.palavras {
                                            if let Some(f) = p.falante {
                                                *rel.palavras_por_falante.entry(format!("canal{}:falante{}", s.canal, f)).or_default() += 1;
                                            }
                                        }
                                        if let Some(n) = cfg.mostrar_inicio {
                                            let inicio_txt: String = s.texto.chars().take(n).collect();
                                            eprintln!("[final c{} {}–{} ms] {inicio_txt}…", s.canal, s.start_ms, s.end_ms);
                                        }
                                        gravar_texto(&mut eventos, linha_evento(&ev, conexao))?;
                                        gravar_linha(&mut transcricao, s)?;
                                        rel.finais.push(s.clone());
                                    }
                                    Evento::Parcial(s) => {
                                        latencias_parcial.push(agora_ms - s.end_ms as f64);
                                        gravar_texto(&mut eventos, linha_evento(&ev, conexao))?;
                                    }
                                    Evento::Duplicado { .. } => {
                                        gravar_texto(&mut eventos, linha_evento(&ev, conexao))?;
                                    }
                                    Evento::Ignorado(_) => {}
                                }
                                t.confirmar_ms(m.confirmado_ms());
                            }
                            Ok(MensagemServidor::Metadata(md)) => {
                                rel.metadata_recebidos += 1;
                                if let Some(id) = md.request_id
                                    && !rel.request_ids.contains(&id)
                                {
                                    rel.request_ids.push(id);
                                }
                            }
                            Ok(MensagemServidor::UtteranceEnd(_)) => rel.utterance_end += 1,
                            Ok(MensagemServidor::SpeechStarted) => rel.speech_started += 1,
                            Ok(MensagemServidor::Error(e)) => {
                                let d = e.description.or(e.message).unwrap_or_default();
                                rel.erros.push(format!("erro do servidor: {} {}", e.variant.unwrap_or_default(), d));
                            }
                            Ok(MensagemServidor::Outra) | Err(_) => rel.mensagens_desconhecidas += 1,
                        }
                    }
                    Some(Ok(Message::Close(frame))) => {
                        if close_enviado.is_some() {
                            break FimConexao::Concluida;
                        }
                        let motivo = frame.map(|f| format!("{} {}", u16::from(f.code), f.reason)).unwrap_or_else(|| "sem código".into());
                        break FimConexao::Caiu(format!("servidor fechou: {motivo}"));
                    }
                    Some(Ok(_)) => {}
                    Some(Err(e)) => {
                        break FimConexao::Caiu(format!("erro de leitura: {e}"));
                    }
                    None => {
                        if close_enviado.is_some() {
                            break FimConexao::Concluida;
                        }
                        break FimConexao::Caiu("conexão encerrada sem frame de fechamento".into());
                    }
                },
                _ = sleep_until(acordar.into()) => {
                    let agora = Instant::now();
                    if let Some(em) = envio_em
                        && agora >= em
                    {
                        let (n, dados) = match t.proximo() {
                            Some(q) => (q.amostras.len() / audio.canais as usize, bytes_le(&q.amostras)),
                            None => continue,
                        };
                        if let Err(e) = tx.send(Message::Binary(dados.into())).await {
                            break FimConexao::Caiu(format!("erro de envio: {e}"));
                        }
                        enviado_conexao_ms += n as f64 * 1000.0 / taxa;
                        ultimo_envio = agora;
                    } else if agora >= keepalive_em {
                        if let Err(e) = tx.send(Message::Text(KEEPALIVE.into())).await {
                            break FimConexao::Caiu(format!("erro de envio: {e}"));
                        }
                        ultimo_envio = agora;
                    }
                }
            }
        };

        match fim {
            FimConexao::Concluida => {
                let mut ws = tx.reunite(rx).ok();
                if let Some(ws) = ws.as_mut() {
                    let _ = timeout(Duration::from_secs(2), ws.close(None)).await;
                }
                break 'conexoes;
            }
            FimConexao::Caiu(motivo) => {
                // queda abrupta: solta o socket sem fechar
                drop(tx);
                drop(rx);
                let numero = rel.quedas.len() as u32 + 1;
                eprintln!(
                    "queda {numero}: {motivo}; áudio em {:.0} ms, finalizado até {:.0} ms",
                    relogio_ms(Instant::now()),
                    m.confirmado_ms()
                );
                queda_aberta = Some((
                    Instant::now(),
                    Queda {
                        numero,
                        motivo,
                        posicao_audio_ms: relogio_ms(Instant::now()).min(rel.audio_ms),
                        confirmado_ms: m.confirmado_ms(),
                        tentativas: 0,
                        sem_conexao_ms: 0,
                        reenviado_ms: 0.0,
                        acumulado_ms: 0.0,
                        recuperacao_ms: None,
                    },
                ));
            }
        }
    }

    for w in [eventos.as_mut(), transcricao.as_mut()].into_iter().flatten() {
        w.flush()?;
    }
    rel.contagem = m.contagem();
    rel.lacunas = m.lacunas().to_vec();
    rel.latencia_final = Latencias::de(&mut latencias);
    rel.latencia_parcial = Latencias::de(&mut latencias_parcial);
    rel.maior_pendencia_ms = t.maior_pendencia_amostras() as f64 * 1000.0 / taxa;
    rel.duracao_parede_ms = parede.elapsed().as_millis() as u64;
    Ok(rel)
}
