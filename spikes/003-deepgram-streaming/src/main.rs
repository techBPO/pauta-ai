//! Executável do spike S3.
//!
//! Modo obrigatório: `--simulado` (servidor local, sem chave) ou `--deepgram` (API real; lê a
//! chave só de `DEEPGRAM_API_KEY` e recusa rodar sem ela). Veja o README para os comandos.

use std::path::PathBuf;
use std::process::ExitCode;

use anyhow::{Context, bail};
use deepgram_streaming::audio::{Referencia, ler_wav};
use deepgram_streaming::avaliacao::conferir;
use deepgram_streaming::cliente::{Chave, ConfigCliente, executar};
use deepgram_streaming::protocolo::{Parametros, URL_PADRAO, URL_UE};
use deepgram_streaming::reconexao::Backoff;
use deepgram_streaming::simulado::{ConfigServidor, ServidorSimulado};
use deepgram_streaming::{duracao_ms, instalar_tls};

const AJUDA: &str = "\
uso: deepgram_streaming (--simulado | --deepgram) --entrada <wav> [opções]

  --entrada <wav>             WAV PCM 16 bits, 16 kHz, mono ou estéreo (mic | sistema)
  --saida <dir>               onde gravar eventos.jsonl (só métricas) e relatorio.json (padrão out/<modo>)
  --salvar-transcricao        grava também transcricao.jsonl com o TEXTO dos finais (artefato de
                              avaliação; apague depois de usar; nunca vai para o Git)
  --multicanal                estéreo com multichannel=true (um resultado por canal);
                              sem isso, um estéreo é mixado para mono antes de enviar
  --diarizar                  diarize_model=latest (substitui o diarize=true, obsoleto)
  --derrubar-em <t,...>       o cliente derruba a conexão nessas posições do áudio (ex.: 60s,150s)
  --servidor-derruba-em <t,…> (só --simulado) a conexão i cai depois de receber t_i de áudio
  --referencia <json>         confere os finais contra a referência gerada por `preparar`
  --quadro-ms <n>             tamanho do pacote de áudio, 20–100 (padrão 50)
  --velocidade <x>            (só --simulado) relógio acelerado; com --deepgram é sempre 1
  --ritmo-recuperacao <x>     ritmo máximo para mandar o atraso acumulado (padrão 1.2)
  --backoff <base,fator,teto> backoff em ms (padrão 500,2,10000)
  --max-tentativas <n>        tentativas por reconexão (padrão 8)
  --modelo <m>                padrão nova-3
  --idioma <código>           padrão pt-BR
  --endpointing <ms>          padrão 300
  --utterance-end-ms <ms>     padrão 1000 (exige interinos)
  --sem-interinos             interim_results=false
  --sem-smart-format          smart_format=false
  --participar-mip            não manda mip_opt_out=true: o áudio e o texto entram no programa de
                              melhoria de modelo da Deepgram (por padrão, fica de fora)
  --regiao <eua|ue>           endpoint (padrão eua = api.deepgram.com; ue = api.eu.deepgram.com)
  --mostrar-inicio <n>        mostra no terminal os n primeiros caracteres de cada final
";

#[derive(Debug)]
struct Args {
    simulado: bool,
    deepgram: bool,
    entrada: PathBuf,
    saida: Option<PathBuf>,
    referencia: Option<PathBuf>,
    derrubar_em: Vec<u64>,
    servidor_derruba_em: Vec<u64>,
    quadro_ms: u32,
    velocidade: f64,
    ritmo_recuperacao: f64,
    backoff: Backoff,
    max_tentativas: u32,
    regiao_ue: bool,
    mostrar_inicio: Option<usize>,
    salvar_transcricao: bool,
    params: Parametros,
}

fn lista_duracoes(v: &str) -> anyhow::Result<Vec<u64>> {
    v.split(',').map(|x| duracao_ms(x).with_context(|| format!("duração inválida: {x:?}"))).collect()
}

fn ler_args() -> anyhow::Result<Args> {
    let mut a = Args {
        simulado: false,
        deepgram: false,
        entrada: PathBuf::new(),
        saida: None,
        referencia: None,
        derrubar_em: vec![],
        servidor_derruba_em: vec![],
        quadro_ms: 50,
        velocidade: 1.0,
        ritmo_recuperacao: 1.2,
        backoff: Backoff { base_ms: 500, fator: 2.0, teto_ms: 10_000 },
        max_tentativas: 8,
        regiao_ue: false,
        mostrar_inicio: None,
        salvar_transcricao: false,
        params: Parametros::default(),
    };
    let mut it = std::env::args().skip(1);
    while let Some(arg) = it.next() {
        let mut valor = || it.next().with_context(|| format!("{arg} precisa de um valor"));
        match arg.as_str() {
            "--simulado" => a.simulado = true,
            "--deepgram" => a.deepgram = true,
            "--entrada" => a.entrada = valor()?.into(),
            "--saida" => a.saida = Some(valor()?.into()),
            "--referencia" => a.referencia = Some(valor()?.into()),
            "--multicanal" => a.params.multicanal = true,
            "--diarizar" => a.params.diarizar = true,
            "--derrubar-em" => a.derrubar_em = lista_duracoes(&valor()?)?,
            "--servidor-derruba-em" => a.servidor_derruba_em = lista_duracoes(&valor()?)?,
            "--quadro-ms" => a.quadro_ms = valor()?.parse()?,
            "--velocidade" => a.velocidade = valor()?.parse()?,
            "--ritmo-recuperacao" => a.ritmo_recuperacao = valor()?.parse()?,
            "--backoff" => {
                let v = valor()?;
                let p: Vec<&str> = v.split(',').collect();
                if p.len() != 3 {
                    bail!("--backoff espera base,fator,teto");
                }
                a.backoff = Backoff { base_ms: p[0].parse()?, fator: p[1].parse()?, teto_ms: p[2].parse()? };
            }
            "--max-tentativas" => a.max_tentativas = valor()?.parse()?,
            "--modelo" => a.params.modelo = valor()?,
            "--idioma" => a.params.idioma = valor()?,
            "--endpointing" => a.params.endpointing_ms = Some(valor()?.parse()?),
            "--utterance-end-ms" => a.params.utterance_end_ms = Some(valor()?.parse()?),
            "--sem-interinos" => a.params.interinos = false,
            "--sem-smart-format" => a.params.smart_format = false,
            "--participar-mip" => a.params.mip_opt_out = false,
            "--salvar-transcricao" => a.salvar_transcricao = true,
            "--regiao" => {
                a.regiao_ue = match valor()?.as_str() {
                    "eua" => false,
                    "ue" => true,
                    r => bail!("região desconhecida: {r}"),
                }
            }
            "--mostrar-inicio" => a.mostrar_inicio = Some(valor()?.parse()?),
            "-h" | "--ajuda" | "--help" => {
                print!("{AJUDA}");
                std::process::exit(0);
            }
            outro => bail!("argumento desconhecido: {outro}\n\n{AJUDA}"),
        }
    }
    if a.simulado == a.deepgram {
        bail!("escolha exatamente um modo: --simulado ou --deepgram\n\n{AJUDA}");
    }
    if a.entrada.as_os_str().is_empty() {
        bail!("falta --entrada\n\n{AJUDA}");
    }
    if !(20..=100).contains(&a.quadro_ms) {
        bail!("--quadro-ms precisa ficar entre 20 e 100");
    }
    if a.deepgram {
        if a.velocidade != 1.0 {
            bail!("--velocidade só vale no modo --simulado (o Deepgram recebe em tempo real)");
        }
        if !a.servidor_derruba_em.is_empty() {
            bail!("--servidor-derruba-em só vale no modo --simulado");
        }
        if a.ritmo_recuperacao > 1.25 {
            bail!("--ritmo-recuperacao acima de 1,25× o tempo real não é aceito pelo Deepgram");
        }
    }
    if a.velocidade <= 0.0 || a.ritmo_recuperacao < 1.0 {
        bail!("--velocidade > 0 e --ritmo-recuperacao ≥ 1");
    }
    Ok(a)
}

async fn rodar() -> anyhow::Result<()> {
    let args = ler_args()?;
    instalar_tls();

    let mut audio = ler_wav(&args.entrada)?;
    if audio.canais > 2 {
        bail!("até 2 canais (mic, sistema)");
    }
    if audio.canais == 2 && !args.params.multicanal {
        eprintln!("entrada estéreo sem --multicanal: mixando para mono antes de enviar");
        audio = audio.para_mono();
    }
    let mut params = args.params.clone();
    params.taxa = audio.taxa;
    params.canais = audio.canais;
    if audio.taxa != 16_000 {
        eprintln!("aviso: a amostra está em {} Hz (o spike foi pensado para 16 kHz)", audio.taxa);
    }

    let modo = if args.simulado { "simulado" } else { "deepgram" };
    let saida = args.saida.clone().unwrap_or_else(|| PathBuf::from("out").join(modo));
    std::fs::create_dir_all(&saida)?;

    let mut servidor = None;
    let (url_base, chave) = if args.simulado {
        let s =
            ServidorSimulado::iniciar(ConfigServidor { quedas_ms: args.servidor_derruba_em.clone() }).await?;
        let url = s.url_base();
        servidor = Some(s);
        (url, None)
    } else {
        let chave = match std::env::var("DEEPGRAM_API_KEY") {
            Ok(v) if !v.trim().is_empty() => v.trim().to_string(),
            _ => bail!(
                "S3 aguardando chave: defina DEEPGRAM_API_KEY no ambiente (nunca em arquivo do repositório) \
                 depois do ok do mantenedor. Para testar sem chave, use --simulado."
            ),
        };
        let base = if args.regiao_ue { URL_UE } else { URL_PADRAO };
        (base.to_string(), Some(Chave::new(chave)))
    };

    let mut cfg = ConfigCliente::new(params.url(&url_base), params.canais_resultado());
    cfg.chave = chave;
    cfg.quadro_ms = args.quadro_ms;
    cfg.velocidade = args.velocidade;
    cfg.ritmo_recuperacao = args.ritmo_recuperacao;
    cfg.derrubar_em_ms = args.derrubar_em.clone();
    cfg.backoff = args.backoff;
    cfg.max_tentativas = args.max_tentativas;
    cfg.mostrar_inicio = args.mostrar_inicio;
    cfg.saida_eventos = Some(saida.join("eventos.jsonl"));
    if args.salvar_transcricao {
        let p = saida.join("transcricao.jsonl");
        eprintln!(
            "--salvar-transcricao: o texto dos finais vai para {} (apague depois da avaliação)",
            p.display()
        );
        cfg.saida_transcricao = Some(p);
    }

    eprintln!(
        "modo {modo}: {:.1} s de áudio, {} canal(is) enviado(s), {} de resultado; query: {}",
        audio.duracao_ms() / 1000.0,
        audio.canais,
        params.canais_resultado(),
        params.query()
    );
    let rel = executar(cfg, audio).await?;

    let mut json = serde_json::to_value(&rel)?;
    json["modo"] = modo.into();
    json["query"] = params.query().into();
    if let Some(r) = &args.referencia {
        let referencia: Referencia = serde_json::from_slice(&std::fs::read(r)?)?;
        let ignorar_canal = params.canais_resultado() == 1;
        let c = conferir(&rel.finais, &referencia.trechos, ignorar_canal);
        eprintln!(
            "referência: {} trechos; {} com exatamente 1 palavra, {} sem nenhuma, {} com mais de uma; {} palavras fora; diarização: {}",
            c.trechos,
            c.com_uma_palavra,
            c.sem_palavra,
            c.com_mais_de_uma,
            c.palavras_fora,
            c.acerto_diarizacao.map(|x| format!("{:.1}%", x * 100.0)).unwrap_or_else(|| "–".into())
        );
        json["conferencia"] = serde_json::to_value(&c)?;
    }
    if let Some(s) = &servidor {
        let e = s.estatisticas.lock().unwrap().clone();
        json["servidorSimulado"] = serde_json::json!({
            "conexoes": e.conexoes,
            "quedasProvocadas": e.quedas_provocadas,
            "closeStreamRecebidos": e.close_stream_recebidos,
            "keepalives": e.keepalives,
            "autorizacaoVista": e.autorizacao_vista,
            "audioRecebidoMsPorConexao": e.audio_recebido_ms,
        });
    }
    let caminho = saida.join("relatorio.json");
    std::fs::write(&caminho, serde_json::to_string_pretty(&json)?)?;

    let c = rel.contagem;
    eprintln!(
        "fim: {} conexão(ões), {} queda(s); finais {} (duplicados descartados {}, palavras descartadas {}), parciais {}; \
         lacunas {}; violações INV-02 {}; latência do final p50 {:.0} ms / p95 {:.0} ms; parede {:.1} s",
        rel.conexoes,
        rel.quedas.len(),
        c.finais,
        c.finais_duplicados,
        c.palavras_descartadas,
        c.parciais,
        rel.lacunas.len(),
        rel.violacoes_inv02,
        rel.latencia_final.p50_ms,
        rel.latencia_final.p95_ms,
        rel.duracao_parede_ms as f64 / 1000.0
    );
    eprintln!(
        "  latência do parcial p50 {:.0} ms / p95 {:.0} ms ({} parciais)",
        rel.latencia_parcial.p50_ms, rel.latencia_parcial.p95_ms, rel.latencia_parcial.amostras
    );
    for (i, c) in rel.canais.iter().enumerate() {
        eprintln!(
            "  canal {i}: {} finais ({} vazios), maior salto da fronteira {} ms, maior atraso da fronteira {:.0} ms",
            c.finais_recebidos, c.finais_vazios, c.maior_salto_fronteira_ms, c.maior_atraso_fronteira_ms
        );
    }
    for q in &rel.quedas {
        eprintln!(
            "  queda {}: {} | áudio {:.0} ms, finalizado até {:.0} ms | {} tentativa(s), {} ms sem conexão | \
             reenviado {:.0} ms + acumulado {:.0} ms | recuperação {}",
            q.numero,
            q.motivo,
            q.posicao_audio_ms,
            q.confirmado_ms,
            q.tentativas,
            q.sem_conexao_ms,
            q.reenviado_ms,
            q.acumulado_ms,
            q.recuperacao_ms.map(|x| format!("{x} ms")).unwrap_or_else(|| "–".into())
        );
    }
    if !rel.erros.is_empty() {
        eprintln!("  erros: {:?}", rel.erros);
    }
    eprintln!("relatório: {}", caminho.display());
    Ok(())
}

#[tokio::main]
async fn main() -> ExitCode {
    match rodar().await {
        Ok(()) => ExitCode::SUCCESS,
        Err(e) => {
            eprintln!("erro: {e:#}");
            ExitCode::from(2)
        }
    }
}
