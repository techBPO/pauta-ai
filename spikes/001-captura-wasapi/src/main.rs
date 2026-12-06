//! Spike S1: captura WASAPI do microfone e do loopback em streams separados.
//!
//! Subcomandos:
//! - `gravar`: grava os dois streams, detecta lacunas, mede a deriva e normaliza para 16 kHz mono.
//! - `dispositivos`: lista as saídas e entradas ativas, marcando as padrão.
//! - `trocar-saida <trecho do nome>`: troca a saída padrão (IPolicyConfig) e imprime o QPC da troca.

mod politica;

use std::collections::BTreeMap;
use std::fs::{self, File};
use std::io::{BufWriter, Write};
use std::path::{Path, PathBuf};
use std::sync::atomic::{AtomicBool, AtomicU64, Ordering};
use std::sync::mpsc::{self, Receiver, Sender};
use std::sync::{Arc, Mutex};
use std::thread;
use std::time::{Duration, Instant};

use captura_wasapi::audio::{self, TAXA_NORMALIZADA};
use captura_wasapi::deriva::{Medida, MedidorDeDeriva, deriva_entre};
use captura_wasapi::lacunas::{Causa, DetectorDeLacunas, Pacote};
use captura_wasapi::quadros::{PacoteNaSaida, QpcDoQuadro, qpc_do_quadro};
use serde::Serialize;
use serde_json::json;
use wasapi::{
    AudioCaptureClient, AudioClient, Direction, Handle, Role, SampleType, StreamMode, WasapiError,
    WaveFormat, initialize_mta,
};
use windows::Win32::System::Performance::{QueryPerformanceCounter, QueryPerformanceFrequency};

/// Taxa de captura: o motor converte o formato do dispositivo para esta (autoconvert).
const TAXA: u32 = 48_000;
/// Duração do buffer WASAPI pedida: 200 ms, folga para o disco não causar glitch.
const BUFFER_100NS: i64 = 2_000_000;

type Res<T> = Result<T, Box<dyn std::error::Error + Send + Sync>>;

/// QPC atual convertido para unidades de 100 ns (a mesma base dos timestamps do WASAPI).
fn qpc_agora_100ns() -> u64 {
    let mut contagem = 0i64;
    let mut freq = 0i64;
    unsafe {
        let _ = QueryPerformanceCounter(&mut contagem);
        let _ = QueryPerformanceFrequency(&mut freq);
    }
    (contagem as u128 * 10_000_000u128 / freq as u128) as u64
}

// ---------------------------------------------------------------------------
// Registro de eventos (eventos.jsonl)

struct Eventos {
    arquivo: Mutex<BufWriter<File>>,
    t0: Instant,
}

impl Eventos {
    fn new(caminho: &Path) -> Res<Self> {
        Ok(Self {
            arquivo: Mutex::new(BufWriter::new(File::create(caminho)?)),
            t0: Instant::now(),
        })
    }

    fn registrar(&self, tipo: &str, mut campos: serde_json::Value) {
        let t_ms = self.t0.elapsed().as_secs_f64() * 1e3;
        if let Some(obj) = campos.as_object_mut() {
            obj.insert("tipo".into(), json!(tipo));
            obj.insert("t_ms".into(), json!((t_ms * 10.0).round() / 10.0));
            obj.insert("qpc_100ns".into(), json!(qpc_agora_100ns()));
        }
        eprintln!("[{:>9.1} ms] {tipo} {}", t_ms, campos);
        if let Ok(mut f) = self.arquivo.lock() {
            let _ = writeln!(f, "{campos}");
            let _ = f.flush();
        }
    }
}

// ---------------------------------------------------------------------------
// Captura

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
enum Tipo {
    Mic,
    Loopback,
}

impl Tipo {
    fn nome(self) -> &'static str {
        match self {
            Tipo::Mic => "mic",
            Tipo::Loopback => "loopback",
        }
    }
    /// Direção do endpoint (o loopback abre um endpoint de saída em modo captura).
    fn direcao_endpoint(self) -> Direction {
        match self {
            Tipo::Mic => Direction::Capture,
            Tipo::Loopback => Direction::Render,
        }
    }
}

struct Mensagem {
    pacote: Pacote,
    pico: f32,
    amostras: Vec<f32>,
}

struct Compartilhado {
    parar: AtomicBool,
    /// Não reabre na troca do padrão (para observar o que acontece com o stream antigo).
    sem_reabrir: bool,
    /// Incrementado a cada troca do padrão de saída (papel Console).
    geracao_render: AtomicU64,
    /// Incrementado a cada troca do padrão de entrada (papel Console).
    geracao_captura: AtomicU64,
    eventos: Eventos,
}

impl Compartilhado {
    fn geracao(&self, direcao: Direction) -> &AtomicU64 {
        match direcao {
            Direction::Render => &self.geracao_render,
            Direction::Capture => &self.geracao_captura,
        }
    }
}

struct StreamAberto {
    cliente: AudioClient,
    captura: AudioCaptureClient,
    evento: Handle,
    buffer: Vec<u8>,
    dispositivo: String,
    /// Id do endpoint aberto (`None` no modo autoroteado).
    id: Option<String>,
}

fn formato(canais: usize) -> WaveFormat {
    WaveFormat::new(32, 32, SampleType::Float, TAXA as usize, canais, None)
}

/// Dispositivo padrão do tipo, ou o primeiro cujo nome contém `nome_fixo`.
fn achar_dispositivo(tipo: Tipo, nome_fixo: Option<&str>) -> Result<wasapi::Device, WasapiError> {
    let enumr = wasapi::DeviceEnumerator::new()?;
    let Some(trecho) = nome_fixo else {
        return enumr.get_default_device(tipo.direcao_endpoint());
    };
    let trecho = trecho.to_lowercase();
    for dev in &enumr.get_device_collection(tipo.direcao_endpoint())? {
        let dev = dev?;
        if dev.get_friendlyname()?.to_lowercase().contains(&trecho) {
            return Ok(dev);
        }
    }
    Err(WasapiError::DeviceNotFound(trecho))
}

fn canais_do_dispositivo(tipo: Tipo, nome_fixo: Option<&str>) -> Res<usize> {
    let dev = achar_dispositivo(tipo, nome_fixo)?;
    Ok(dev.get_iaudioclient()?.get_mixformat()?.get_nchannels() as usize)
}

fn abrir(
    tipo: Tipo,
    canais: usize,
    autoroteado: bool,
    nome_fixo: Option<&str>,
) -> Result<StreamAberto, WasapiError> {
    let (mut cliente, dispositivo, id) = if autoroteado {
        (
            AudioClient::new_default_device_client(tipo.direcao_endpoint())?,
            "padrão (autoroteado)".to_string(),
            None,
        )
    } else {
        let dev = achar_dispositivo(tipo, nome_fixo)?;
        let nome = dev.get_friendlyname().unwrap_or_default();
        (dev.get_iaudioclient()?, nome, dev.get_id().ok())
    };
    let fmt = formato(canais);
    cliente.initialize_client(
        &fmt,
        Direction::Capture,
        StreamMode::EventsShared {
            autoconvert: true,
            buffer_duration_hns: BUFFER_100NS,
        },
        None,
    )?;
    let evento = cliente.set_get_eventhandle()?;
    let captura = cliente.get_audiocaptureclient()?;
    let quadros_buffer = cliente.get_buffer_size()? as usize;
    Ok(StreamAberto {
        cliente,
        captura,
        evento,
        buffer: vec![0u8; quadros_buffer * fmt.get_blockalign() as usize],
        dispositivo,
        id,
    })
}

enum Fim {
    Parar,
    TrocaDoPadrao,
}

#[allow(clippy::too_many_arguments)]
fn laco_captura(
    s: &mut StreamAberto,
    tipo: Tipo,
    canais: usize,
    segue_padrao: bool,
    mut geracao_vista: u64,
    reaberto: &mut bool,
    comp: &Compartilhado,
    tx: &Sender<Mensagem>,
) -> Result<Fim, WasapiError> {
    s.cliente.start_stream()?;
    let bytes_quadro = canais * 4;
    loop {
        if comp.parar.load(Ordering::Relaxed) {
            return Ok(Fim::Parar);
        }
        let geracao = comp.geracao(tipo.direcao_endpoint()).load(Ordering::SeqCst);
        if segue_padrao && geracao != geracao_vista {
            // O Windows manda várias notificações por troca (uma por papel, às vezes
            // repetidas): só reabre se o padrão for mesmo outro dispositivo.
            let padrao = wasapi::DeviceEnumerator::new()?
                .get_default_device(tipo.direcao_endpoint())?
                .get_id()?;
            if Some(&padrao) != s.id.as_ref() {
                return Ok(Fim::TrocaDoPadrao);
            }
            geracao_vista = geracao;
        }
        // Timeout não é erro: o loopback fica sem eventos quando nada toca.
        let _ = s.evento.wait_for_event(100);
        loop {
            let proximo = s.captura.get_next_packet_size()?.unwrap_or(0);
            if proximo == 0 {
                break;
            }
            let (quadros, info) = s.captura.read_from_device(&mut s.buffer)?;
            if quadros == 0 {
                break;
            }
            let bytes = &s.buffer[..quadros as usize * bytes_quadro];
            let amostras: Vec<f32> = bytes
                .as_chunks::<4>()
                .0
                .iter()
                .map(|b| f32::from_le_bytes(*b))
                .collect();
            let pico = amostras.iter().fold(0f32, |m, x| m.max(x.abs()));
            let pacote = Pacote {
                qpc_100ns: info.timestamp,
                posicao_dispositivo: info.index,
                quadros,
                descontinuidade: info.flags.data_discontinuity,
                silencioso: info.flags.silent,
                erro_timestamp: info.flags.timestamp_error,
                primeiro_apos_reabertura: *reaberto,
            };
            *reaberto = false;
            if tx
                .send(Mensagem {
                    pacote,
                    pico,
                    amostras,
                })
                .is_err()
            {
                return Ok(Fim::Parar);
            }
        }
    }
}

fn thread_captura(
    tipo: Tipo,
    canais: usize,
    autoroteado: bool,
    nome_fixo: Option<String>,
    comp: Arc<Compartilhado>,
    tx: Sender<Mensagem>,
) {
    let _ = initialize_mta();
    let mut reaberto = false;
    let mut aberturas = 0u32;
    while !comp.parar.load(Ordering::Relaxed) {
        let geracao_vista = comp.geracao(tipo.direcao_endpoint()).load(Ordering::SeqCst);
        let mut s = match abrir(tipo, canais, autoroteado, nome_fixo.as_deref()) {
            Ok(s) => s,
            Err(e) => {
                comp.eventos.registrar(
                    "erro_ao_abrir",
                    json!({"stream": tipo.nome(), "erro": e.to_string()}),
                );
                thread::sleep(Duration::from_millis(200));
                reaberto = aberturas > 0;
                continue;
            }
        };
        aberturas += 1;
        comp.eventos.registrar(
            "stream_aberto",
            json!({"stream": tipo.nome(), "dispositivo": s.dispositivo, "abertura": aberturas}),
        );
        let r = laco_captura(
            &mut s,
            tipo,
            canais,
            !autoroteado && nome_fixo.is_none() && !comp.sem_reabrir,
            geracao_vista,
            &mut reaberto,
            &comp,
            &tx,
        );
        let _ = s.cliente.stop_stream();
        match r {
            Ok(Fim::Parar) => break,
            Ok(Fim::TrocaDoPadrao) => comp.eventos.registrar(
                "reabrindo_por_troca_do_padrao",
                json!({"stream": tipo.nome(), "dispositivo_antigo": s.dispositivo}),
            ),
            Err(e) => comp.eventos.registrar(
                "erro_no_stream",
                json!({"stream": tipo.nome(), "dispositivo": s.dispositivo, "erro": e.to_string()}),
            ),
        }
        reaberto = true;
    }
}

/// Mantém a saída padrão ativa tocando silêncio, para o loopback receber pacotes
/// contínuos mesmo quando nada toca (sem isso o motor não entrega pacotes).
fn thread_manter_saida(comp: Arc<Compartilhado>) {
    let _ = initialize_mta();
    while !comp.parar.load(Ordering::Relaxed) {
        let mut geracao_vista = comp.geracao_render.load(Ordering::SeqCst);
        let r = (|| -> Result<(), WasapiError> {
            let enumr = wasapi::DeviceEnumerator::new()?;
            let dev = enumr.get_default_device(Direction::Render)?;
            let id = dev.get_id()?;
            let mut cliente = dev.get_iaudioclient()?;
            let fmt = formato(2);
            cliente.initialize_client(
                &fmt,
                Direction::Render,
                StreamMode::EventsShared {
                    autoconvert: true,
                    buffer_duration_hns: 1_000_000,
                },
                None,
            )?;
            let evento = cliente.set_get_eventhandle()?;
            let render = cliente.get_audiorenderclient()?;
            let zeros = vec![0u8; cliente.get_buffer_size()? as usize * 8];
            cliente.start_stream()?;
            while !comp.parar.load(Ordering::Relaxed) {
                let geracao = comp.geracao_render.load(Ordering::SeqCst);
                if geracao != geracao_vista {
                    if enumr.get_default_device(Direction::Render)?.get_id()? != id {
                        break;
                    }
                    geracao_vista = geracao;
                }
                let livre = cliente.get_available_space_in_frames()? as usize;
                render.write_to_device(&zeros[..livre * 8], None)?;
                let _ = evento.wait_for_event(100);
            }
            let _ = cliente.stop_stream();
            Ok(())
        })();
        if let Err(e) = r {
            comp.eventos
                .registrar("erro_manter_saida", json!({"erro": e.to_string()}));
            thread::sleep(Duration::from_millis(200));
        }
    }
}

// ---------------------------------------------------------------------------
// Gravação em disco, lacunas e deriva

#[derive(Default, Serialize)]
struct PorCausa {
    quantidade: u64,
    total_ms: f64,
    maior_ms: f64,
}

#[derive(Serialize)]
struct ResumoStream {
    canais: usize,
    pacotes: u64,
    pacotes_silenciosos: u64,
    pacotes_com_som: u64,
    pacotes_com_descontinuidade: u64,
    pacotes_com_erro_de_timestamp: u64,
    quadros_recebidos: u64,
    quadros_zerados: u64,
    duracao_audio_s: f64,
    qpc_primeiro_100ns: Option<u64>,
    qpc_ultimo_100ns: Option<u64>,
    /// QPC do fim do último pacote (início + duração).
    qpc_fim_ultimo_100ns: Option<u64>,
    /// Do início da sessão ao primeiro pacote (abertura do stream + silêncio inicial sem pacotes).
    inicio_sem_pacotes_ms: Option<f64>,
    /// Do fim do último pacote ao fim da sessão (silêncio final sem pacotes + latência).
    fim_sem_pacotes_ms: Option<f64>,
    lacunas: BTreeMap<String, PorCausa>,
    /// Maior lacuna (positiva) fora as trocas de dispositivo, em ms.
    maior_lacuna_ms: f64,
    /// Maior lacuna de troca de dispositivo, em ms.
    maior_lacuna_troca_ms: f64,
    /// |QPC real - esperado| dos pacotes sem lacuna, em ms.
    jitter_p99_ms: f64,
    jitter_max_ms: f64,
    deriva: Option<Medida>,
}

fn nome_causa(c: Causa) -> &'static str {
    match c {
        Causa::Descontinuidade => "descontinuidade",
        Causa::SemPacotes => "sem_pacotes",
        Causa::TrocaDeDispositivo => "troca_de_dispositivo",
        Causa::Sobreposicao => "sobreposicao",
    }
}

fn thread_gravacao(
    tipo: Tipo,
    canais: usize,
    tolerancia_100ns: u64,
    dir: PathBuf,
    rx: Receiver<Mensagem>,
) -> Res<ResumoStream> {
    let nome = tipo.nome();
    let spec = hound::WavSpec {
        channels: canais as u16,
        sample_rate: TAXA,
        bits_per_sample: 32,
        sample_format: hound::SampleFormat::Float,
    };
    let mut wav = hound::WavWriter::create(dir.join(format!("{nome}_48k.wav")), spec)?;
    let mut csv = BufWriter::new(File::create(dir.join(format!("{nome}_pacotes.csv")))?);
    writeln!(
        csv,
        "seq,qpc_100ns,qpc_ref_100ns,posicao_dispositivo,quadros,inicio_saida_quadros,zeros_antes,descontinuidade,silencioso,erro_timestamp,reabertura,pico"
    )?;
    let mut lac = BufWriter::new(File::create(dir.join(format!("{nome}_lacunas.jsonl")))?);
    let mut det = DetectorDeLacunas::new(TAXA, tolerancia_100ns);
    let mut med = MedidorDeDeriva::new(TAXA);
    let mut r = ResumoStream {
        canais,
        pacotes: 0,
        pacotes_silenciosos: 0,
        pacotes_com_som: 0,
        pacotes_com_descontinuidade: 0,
        pacotes_com_erro_de_timestamp: 0,
        quadros_recebidos: 0,
        quadros_zerados: 0,
        duracao_audio_s: 0.0,
        qpc_primeiro_100ns: None,
        qpc_ultimo_100ns: None,
        qpc_fim_ultimo_100ns: None,
        inicio_sem_pacotes_ms: None,
        fim_sem_pacotes_ms: None,
        lacunas: BTreeMap::new(),
        maior_lacuna_ms: 0.0,
        maior_lacuna_troca_ms: 0.0,
        jitter_p99_ms: 0.0,
        jitter_max_ms: 0.0,
        deriva: None,
    };
    let mut desvios: Vec<u64> = Vec::new();

    for (seq, m) in rx.into_iter().enumerate() {
        let p = m.pacote;
        let d = det.processar(&p);
        if let (None, Some(dv)) = (d.lacuna, d.desvio_100ns) {
            desvios.push(dv.unsigned_abs());
        }
        if let Some(l) = d.lacuna {
            let ms = l.duracao_100ns as f64 / 1e4;
            writeln!(
                lac,
                "{}",
                json!({
                    "stream": nome,
                    "seq": seq,
                    "causa": l.causa,
                    "duracao_ms": ms,
                    "quadros_zerados": l.quadros_zerados,
                    "inicio_saida_s": l.inicio_saida_quadros as f64 / TAXA as f64,
                    "qpc_esperado_100ns": l.qpc_esperado_100ns,
                    "qpc_real_100ns": l.qpc_real_100ns,
                })
            )?;
            let e = r.lacunas.entry(nome_causa(l.causa).into()).or_default();
            e.quantidade += 1;
            e.total_ms += ms;
            e.maior_ms = e.maior_ms.max(ms.abs());
            if l.causa == Causa::TrocaDeDispositivo {
                r.maior_lacuna_troca_ms = r.maior_lacuna_troca_ms.max(ms);
            } else {
                r.maior_lacuna_ms = r.maior_lacuna_ms.max(ms);
            }
            med.quebrar_secao();
        }
        if p.erro_timestamp {
            med.registrar_sem_timestamp();
        } else {
            med.registrar(p.qpc_100ns, p.quadros);
        }
        for _ in 0..d.zeros_antes as usize * canais {
            wav.write_sample(0f32)?;
        }
        for x in &m.amostras {
            wav.write_sample(*x)?;
        }
        writeln!(
            csv,
            "{seq},{},{},{},{},{},{},{},{},{},{},{:.5}",
            p.qpc_100ns,
            d.qpc_referencia_100ns
                .map(|q| q.to_string())
                .unwrap_or_default(),
            p.posicao_dispositivo,
            p.quadros,
            d.inicio_saida_quadros,
            d.zeros_antes,
            p.descontinuidade as u8,
            p.silencioso as u8,
            p.erro_timestamp as u8,
            p.primeiro_apos_reabertura as u8,
            m.pico
        )?;
        r.pacotes += 1;
        r.pacotes_silenciosos += p.silencioso as u64;
        r.pacotes_com_som += (m.pico > 1e-4) as u64;
        r.pacotes_com_descontinuidade += p.descontinuidade as u64;
        r.pacotes_com_erro_de_timestamp += p.erro_timestamp as u64;
        r.quadros_recebidos += p.quadros as u64;
        r.quadros_zerados += d.zeros_antes;
        r.qpc_primeiro_100ns.get_or_insert(p.qpc_100ns);
        r.qpc_ultimo_100ns = Some(p.qpc_100ns);
        r.qpc_fim_ultimo_100ns = Some(p.qpc_100ns + p.quadros as u64 * 10_000_000 / TAXA as u64);
    }
    wav.finalize()?;
    csv.flush()?;
    lac.flush()?;
    r.duracao_audio_s = det.quadros_na_saida() as f64 / TAXA as f64;
    r.deriva = med.medida();
    desvios.sort_unstable();
    if let Some(max) = desvios.last() {
        r.jitter_max_ms = *max as f64 / 1e4;
        r.jitter_p99_ms = desvios[desvios.len() * 99 / 100] as f64 / 1e4;
    }
    Ok(r)
}

/// Lê o WAV de 48 kHz, converte para mono e reamostra para 16 kHz PCM 16 bits.
fn normalizar(dir: &Path, nome: &str) -> Res<()> {
    let mut leitor = hound::WavReader::open(dir.join(format!("{nome}_48k.wav")))?;
    let spec = leitor.spec();
    let amostras: Vec<f32> = leitor.samples::<f32>().collect::<Result<_, _>>()?;
    let mono = audio::para_mono(&amostras, spec.channels as usize);
    drop(amostras);
    let saida = audio::reamostrar_para_16k(&mono, spec.sample_rate);
    let mut w = hound::WavWriter::create(
        dir.join(format!("{nome}_16k.wav")),
        hound::WavSpec {
            channels: 1,
            sample_rate: TAXA_NORMALIZADA,
            bits_per_sample: 16,
            sample_format: hound::SampleFormat::Int,
        },
    )?;
    for x in saida {
        w.write_sample(audio::f32_para_i16(x))?;
    }
    w.finalize()?;
    Ok(())
}

// ---------------------------------------------------------------------------
// Subcomandos

struct Opcoes {
    duracao_s: u64,
    saida: PathBuf,
    tolerancia_ms: f64,
    manter_saida: bool,
    loopback_autoroteado: bool,
    com_mic: bool,
    sem_reabrir: bool,
    mic: Option<String>,
}

fn ler_opcoes(args: &[String]) -> Res<Opcoes> {
    let mut o = Opcoes {
        duracao_s: 60,
        saida: PathBuf::from("out").join(format!("sessao-{}", qpc_agora_100ns() / 10_000_000)),
        tolerancia_ms: 2.0,
        manter_saida: true,
        loopback_autoroteado: false,
        com_mic: true,
        sem_reabrir: false,
        mic: None,
    };
    let mut i = 0;
    while i < args.len() {
        let valor = || -> Res<&String> {
            args.get(i + 1)
                .ok_or_else(|| format!("falta valor para {}", args[i]).into())
        };
        match args[i].as_str() {
            "--duracao" => {
                o.duracao_s = valor()?.parse()?;
                i += 1;
            }
            "--saida" => {
                o.saida = PathBuf::from(valor()?);
                i += 1;
            }
            "--tolerancia-ms" => {
                o.tolerancia_ms = valor()?.parse()?;
                i += 1;
            }
            "--sem-manter-saida" => o.manter_saida = false,
            "--loopback-autoroteado" => o.loopback_autoroteado = true,
            "--sem-mic" => o.com_mic = false,
            "--sem-reabrir" => o.sem_reabrir = true,
            "--mic" => {
                o.mic = Some(valor()?.clone());
                i += 1;
            }
            outro => return Err(format!("opção desconhecida: {outro}").into()),
        }
        i += 1;
    }
    Ok(o)
}

fn gravar(o: Opcoes) -> Res<()> {
    initialize_mta().ok()?;
    fs::create_dir_all(&o.saida)?;
    let comp = Arc::new(Compartilhado {
        parar: AtomicBool::new(false),
        sem_reabrir: o.sem_reabrir,
        geracao_render: AtomicU64::new(0),
        geracao_captura: AtomicU64::new(0),
        eventos: Eventos::new(&o.saida.join("eventos.jsonl"))?,
    });
    comp.eventos.registrar(
        "inicio",
        json!({
            "duracao_s": o.duracao_s,
            "tolerancia_ms": o.tolerancia_ms,
            "manter_saida": o.manter_saida,
            "loopback_autoroteado": o.loopback_autoroteado,
            "mic": o.mic.as_deref().unwrap_or("padrão"),
            "sem_reabrir": o.sem_reabrir,
        }),
    );

    // Notificações de troca de dispositivo (IMMNotificationClient).
    let enumr = wasapi::DeviceEnumerator::new()?;
    let mut cb = wasapi::DeviceEventCallbacks::new();
    let c = comp.clone();
    cb.set_default_device_callback(move |direcao, papel, id| {
        let console = matches!(papel, Role::Console);
        if console {
            c.geracao(direcao).fetch_add(1, Ordering::SeqCst);
        }
        c.eventos.registrar(
            "padrao_mudou",
            json!({"direcao": direcao.to_string(), "papel": papel.to_string(), "tem_dispositivo": id.is_some()}),
        );
    });
    let c = comp.clone();
    cb.set_device_state_callback(move |_id, estado| {
        c.eventos
            .registrar("estado_dispositivo", json!({"estado": estado.to_string()}));
    });
    let _registro = enumr.register_notification_callback(cb)?;

    let tol_100ns = (o.tolerancia_ms * 1e4) as u64;
    let mut tipos = vec![Tipo::Loopback];
    if o.com_mic {
        tipos.insert(0, Tipo::Mic);
    }
    let mut capturas = Vec::new();
    let mut gravacoes = Vec::new();
    for tipo in tipos {
        let nome_fixo = if tipo == Tipo::Mic {
            o.mic.clone()
        } else {
            None
        };
        let canais = canais_do_dispositivo(tipo, nome_fixo.as_deref())?;
        let (tx, rx) = mpsc::channel();
        let dir = o.saida.clone();
        gravacoes.push((
            tipo,
            thread::spawn(move || thread_gravacao(tipo, canais, tol_100ns, dir, rx)),
        ));
        let c = comp.clone();
        let auto = o.loopback_autoroteado && tipo == Tipo::Loopback;
        capturas.push(thread::spawn(move || {
            thread_captura(tipo, canais, auto, nome_fixo, c, tx)
        }));
    }
    let manter = o.manter_saida.then(|| {
        let c = comp.clone();
        thread::spawn(move || thread_manter_saida(c))
    });

    let qpc_sessao_inicio = qpc_agora_100ns();
    let inicio = Instant::now();
    while inicio.elapsed() < Duration::from_secs(o.duracao_s) {
        thread::sleep(Duration::from_millis(250));
        let s = inicio.elapsed().as_secs();
        if s > 0 && s.is_multiple_of(30) && inicio.elapsed().subsec_millis() < 250 {
            eprintln!("... {s} s de {}", o.duracao_s);
        }
    }
    let qpc_sessao_fim = qpc_agora_100ns();
    comp.parar.store(true, Ordering::SeqCst);
    for h in capturas {
        let _ = h.join();
    }
    if let Some(h) = manter {
        let _ = h.join();
    }
    let mut resumos = BTreeMap::new();
    for (tipo, h) in gravacoes {
        let mut r = h
            .join()
            .map_err(|_| "thread de gravação entrou em pânico")??;
        r.inicio_sem_pacotes_ms = r
            .qpc_primeiro_100ns
            .map(|q| (q as f64 - qpc_sessao_inicio as f64) / 1e4);
        r.fim_sem_pacotes_ms = r
            .qpc_fim_ultimo_100ns
            .map(|q| (qpc_sessao_fim as f64 - q as f64) / 1e4);
        resumos.insert(tipo.nome().to_string(), r);
    }
    comp.eventos.registrar("fim_da_captura", json!({}));

    for nome in resumos.keys() {
        let t = Instant::now();
        normalizar(&o.saida, nome)?;
        comp.eventos.registrar(
            "normalizado_16k",
            json!({"stream": nome, "segundos": t.elapsed().as_secs_f64()}),
        );
    }

    let entre = match (resumos.get("mic"), resumos.get("loopback")) {
        (Some(m), Some(l)) => match (m.deriva, l.deriva) {
            (Some(a), Some(b)) => Some(deriva_entre(&a, &b)),
            _ => None,
        },
        _ => None,
    };
    let maior = resumos
        .values()
        .map(|r| r.maior_lacuna_ms)
        .fold(0f64, f64::max);
    let resumo = json!({
        "duracao_pedida_s": o.duracao_s,
        "taxa_captura_hz": TAXA,
        "tolerancia_ms": o.tolerancia_ms,
        "manter_saida": o.manter_saida,
        "loopback_autoroteado": o.loopback_autoroteado,
        "streams": resumos,
        "deriva_mic_menos_loopback": entre,
        "maior_lacuna_fora_trocas_ms": maior,
        "criterio_nenhuma_lacuna_maior_que_100ms": maior <= 100.0,
    });
    fs::write(
        o.saida.join("resumo.json"),
        serde_json::to_string_pretty(&resumo)?,
    )?;
    println!("{}", serde_json::to_string_pretty(&resumo)?);
    Ok(())
}

fn dispositivos() -> Res<()> {
    initialize_mta().ok()?;
    let enumr = wasapi::DeviceEnumerator::new()?;
    for direcao in [Direction::Render, Direction::Capture] {
        let padrao = enumr.get_default_device(direcao)?.get_id()?;
        println!("== {direcao} ==");
        for dev in &enumr.get_device_collection(direcao)? {
            let dev = dev?;
            let marca = if dev.get_id()? == padrao { "*" } else { " " };
            let fmt = dev.get_iaudioclient()?.get_mixformat()?;
            println!(
                "{marca} {} [{} Hz, {} canais]",
                dev.get_friendlyname()?,
                fmt.get_samplespersec(),
                fmt.get_nchannels()
            );
        }
    }
    Ok(())
}

fn trocar_saida(trecho: &str) -> Res<()> {
    initialize_mta().ok()?;
    let enumr = wasapi::DeviceEnumerator::new()?;
    let trecho_min = trecho.to_lowercase();
    let mut achado = None;
    for dev in &enumr.get_device_collection(Direction::Render)? {
        let dev = dev?;
        if dev.get_friendlyname()?.to_lowercase().contains(&trecho_min) {
            achado = Some(dev);
            break;
        }
    }
    let dev = achado.ok_or_else(|| format!("nenhuma saída ativa contém '{trecho}'"))?;
    let antes = qpc_agora_100ns();
    politica::definir_padrao(&dev.get_id()?)?;
    let depois = qpc_agora_100ns();
    println!(
        "{}",
        json!({
            "trocou_para": dev.get_friendlyname()?,
            "qpc_antes_100ns": antes,
            "qpc_depois_100ns": depois,
            "chamada_ms": (depois - antes) as f64 / 1e4,
        })
    );
    Ok(())
}

/// Imprime o QPC de um quadro da saída (`<stream>_48k.wav`), lendo `<stream>_pacotes.csv`.
fn qpc_de_quadro(csv: &Path, quadro: u64) -> Res<()> {
    let texto = fs::read_to_string(csv)?;
    let mut linhas = texto.lines();
    let cab: Vec<&str> = linhas.next().ok_or("CSV vazio")?.split(',').collect();
    let col = |nome: &str| -> Res<usize> {
        cab.iter()
            .position(|c| *c == nome)
            .ok_or_else(|| format!("coluna {nome} ausente (CSV de versão antiga?)").into())
    };
    let (c_ref, c_ini, c_q) = (
        col("qpc_ref_100ns")?,
        col("inicio_saida_quadros")?,
        col("quadros")?,
    );
    let mut pacotes = Vec::new();
    for l in linhas {
        let v: Vec<&str> = l.split(',').collect();
        pacotes.push(PacoteNaSaida {
            inicio_saida_quadros: v[c_ini].parse()?,
            qpc_100ns: v[c_ref].parse().ok(),
            quadros: v[c_q].parse()?,
        });
    }
    let (tipo, qpc) = match qpc_do_quadro(&pacotes, quadro, TAXA) {
        Some(QpcDoQuadro::Capturado(q)) => ("capturado", q),
        Some(QpcDoQuadro::Preenchido(q)) => ("preenchido_na_lacuna", q),
        None => return Err("quadro fora da gravação ou sem QPC confiável".into()),
    };
    println!(
        "{}",
        json!({"quadro": quadro, "segundo_no_wav": quadro as f64 / TAXA as f64, "qpc_100ns": qpc, "tipo": tipo})
    );
    Ok(())
}

fn main() {
    let args: Vec<String> = std::env::args().skip(1).collect();
    let r = match args.first().map(String::as_str) {
        Some("gravar") => ler_opcoes(&args[1..]).and_then(gravar),
        Some("dispositivos") => dispositivos(),
        Some("trocar-saida") if args.len() == 2 => trocar_saida(&args[1]),
        Some("qpc-do-quadro") if args.len() == 3 => args[2]
            .parse()
            .map_err(Into::into)
            .and_then(|q| qpc_de_quadro(Path::new(&args[1]), q)),
        _ => {
            eprintln!(
                "uso:\n  captura-wasapi gravar [--duracao S] [--saida DIR] [--tolerancia-ms MS] [--sem-manter-saida] [--loopback-autoroteado] [--sem-mic] [--mic TRECHO] [--sem-reabrir]\n  captura-wasapi dispositivos\n  captura-wasapi trocar-saida <trecho do nome>
  captura-wasapi qpc-do-quadro <stream_pacotes.csv> <quadro do WAV de 48 kHz>"
            );
            std::process::exit(2);
        }
    };
    if let Err(e) = r {
        eprintln!("erro: {e}");
        std::process::exit(1);
    }
}
