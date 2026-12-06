//! Ponta a ponta contra o servidor simulado (sem Deepgram, sem chave, sem rede externa):
//! quedas provocadas pelo servidor e pelo cliente, reconexão com backoff, reenvio e conferência
//! das palavras sintéticas contra a referência.

use std::io::{Read, Write};
use std::net::TcpListener;

use deepgram_streaming::audio::{Audio, Referencia, sintetico};
use deepgram_streaming::avaliacao::conferir;
use deepgram_streaming::cliente::{Chave, ConfigCliente, Relatorio, executar};
use deepgram_streaming::protocolo::Parametros;
use deepgram_streaming::reconexao::Backoff;
use deepgram_streaming::simulado::{ConfigServidor, EstatisticasServidor, ServidorSimulado};

async fn rodar(
    audio: Audio,
    multicanal: bool,
    diarizar: bool,
    quedas_servidor: Vec<u64>,
    derrubar_cliente: Vec<u64>,
) -> (Relatorio, EstatisticasServidor) {
    let servidor = ServidorSimulado::iniciar(ConfigServidor { quedas_ms: quedas_servidor }).await.unwrap();
    let params = Parametros { canais: audio.canais, multicanal, diarizar, ..Parametros::default() };
    let mut cfg = ConfigCliente::new(params.url(&servidor.url_base()), params.canais_resultado());
    cfg.quadro_ms = 20;
    cfg.velocidade = 20.0;
    cfg.backoff = Backoff { base_ms: 20, fator: 2.0, teto_ms: 200 };
    cfg.derrubar_em_ms = derrubar_cliente;
    let rel = executar(cfg, audio).await.unwrap();
    let est = servidor.estatisticas.lock().unwrap().clone();
    (rel, est)
}

fn conferir_tudo(rel: &Relatorio, referencia: &Referencia, ignorar_canal: bool) {
    let c = conferir(&rel.finais, &referencia.trechos, ignorar_canal);
    assert_eq!(c.sem_palavra, 0, "palavras perdidas: {c:?}");
    assert_eq!(c.com_mais_de_uma, 0, "palavras duplicadas: {c:?}");
    assert_eq!(c.palavras_fora, 0, "palavras inventadas: {c:?}");
    assert_eq!(c.com_uma_palavra, referencia.trechos.len());
    assert_eq!(rel.violacoes_inv02, 0);
    assert!(rel.lacunas.is_empty(), "lacunas: {:?}", rel.lacunas);
    for canal in 0..rel.canais_resultado {
        let segs: Vec<_> = rel.finais.iter().filter(|s| s.canal == canal).collect();
        for s in &segs {
            assert!(s.start_ms <= s.end_ms);
        }
        for par in segs.windows(2) {
            assert!(par[1].start_ms >= par[0].end_ms, "sobreposição {:?} {:?}", par[0], par[1]);
        }
    }
}

#[tokio::test]
async fn sem_queda_transcreve_tudo_numa_conexao() {
    let (audio, referencia) = sintetico(11, 30_000, 1, 16_000);
    let (rel, est) = rodar(audio, false, false, vec![], vec![]).await;
    assert_eq!(rel.conexoes, 1);
    assert!(rel.quedas.is_empty());
    assert_eq!(est.close_stream_recebidos, 1);
    assert_eq!(rel.metadata_recebidos, 1);
    assert!(!est.autorizacao_vista, "o modo simulado não pode mandar Authorization");
    conferir_tudo(&rel, &referencia, true);
}

#[tokio::test]
async fn quedas_do_servidor_e_do_cliente_nao_perdem_nem_duplicam_finais() {
    let (audio, referencia) = sintetico(7, 60_000, 1, 16_000);
    // conexão 0 cai com 12 s recebidos, conexão 1 com mais 9 s; o cliente derruba em 45 s
    let (rel, est) = rodar(audio, false, false, vec![12_000, 9_000], vec![45_000]).await;
    assert_eq!(rel.quedas.len(), 3, "{:?}", rel.quedas);
    assert_eq!(rel.conexoes, 4);
    assert_eq!(est.quedas_provocadas, 2);
    for q in &rel.quedas {
        assert!(q.tentativas >= 1);
        // reenvia a partir do último ponto finalizado: o que foi reenviado é o que estava
        // depois da confirmação e antes da queda
        assert!(
            q.reenviado_ms >= 0.0 && q.reenviado_ms <= q.posicao_audio_ms - q.confirmado_ms + 20.0,
            "{q:?}"
        );
    }
    // a 1,2× o tempo real, o atraso só zera se a conexão durar o bastante: a última dura
    let ultima = rel.quedas.last().unwrap();
    assert!(ultima.recuperacao_ms.is_some(), "{ultima:?}");
    conferir_tudo(&rel, &referencia, true);
}

#[tokio::test]
async fn multicanal_com_diarizacao_e_quedas() {
    let (audio, referencia) = sintetico(3, 50_000, 2, 16_000);
    let (rel, est) = rodar(audio, true, true, vec![15_000], vec![33_000]).await;
    assert_eq!(rel.quedas.len(), 2);
    assert!(est.queries[0].contains("multichannel=true") && est.queries[0].contains("channels=2"));
    assert!(est.queries[0].contains("diarize_model=latest"));
    assert!(rel.finais.iter().any(|s| s.canal == 0) && rel.finais.iter().any(|s| s.canal == 1));
    assert!(!rel.palavras_por_falante.is_empty());
    conferir_tudo(&rel, &referencia, false);
}

/// Servidor HTTP mínimo que recusa o upgrade com 401 e os cabeçalhos de erro do Deepgram;
/// devolve o pedido recebido para conferir o cabeçalho de autenticação.
fn servidor_que_recusa() -> (String, std::thread::JoinHandle<(String, u32)>) {
    let ouvinte = TcpListener::bind("127.0.0.1:0").unwrap();
    let url = format!("ws://{}/v1/listen?model=nova-3", ouvinte.local_addr().unwrap());
    let h = std::thread::spawn(move || {
        ouvinte.set_nonblocking(false).unwrap();
        let (mut s, _) = ouvinte.accept().unwrap();
        let mut buf = [0u8; 4096];
        let n = s.read(&mut buf).unwrap();
        let pedido = String::from_utf8_lossy(&buf[..n]).to_string();
        let resp = "HTTP/1.1 401 Unauthorized\r\ndg-error: Invalid credentials.\r\ndg-request-id: teste-123\r\ncontent-length: 0\r\n\r\n";
        s.write_all(resp.as_bytes()).unwrap();
        // conta se o cliente tenta de novo (não deveria: 401 é definitivo)
        ouvinte.set_nonblocking(true).unwrap();
        std::thread::sleep(std::time::Duration::from_millis(500));
        let extras = (0..10).filter(|_| ouvinte.accept().is_ok()).count() as u32;
        (pedido, extras)
    });
    (url, h)
}

#[tokio::test]
async fn chave_recusada_nao_repete_e_nao_vaza_a_chave() {
    let segredo = "valor-ficticio-de-teste-0000";
    let (url, h) = servidor_que_recusa();
    let mut cfg = ConfigCliente::new(url, 1);
    cfg.chave = Some(Chave::new(segredo.into()));
    cfg.backoff = Backoff { base_ms: 10, fator: 2.0, teto_ms: 50 };
    assert_eq!(format!("{:?}", cfg.chave), "Some(Chave(***))");
    assert!(!format!("{cfg:?}").contains(segredo));
    let audio = Audio { taxa: 16_000, canais: 1, amostras: vec![0; 16_000] };
    let erro = executar(cfg, audio).await.unwrap_err().to_string();
    let (pedido, extras) = h.join().unwrap();
    assert!(pedido.to_ascii_lowercase().contains(&format!("authorization: token {segredo}")));
    assert!(
        erro.contains("401") && erro.contains("Invalid credentials.") && erro.contains("teste-123"),
        "{erro}"
    );
    assert!(!erro.contains(segredo), "a chave vazou na mensagem de erro");
    assert_eq!(extras, 0, "401 não deve ser repetido");
}

/// INV-12: o log de eventos guarda só métricas; nenhuma palavra transcrita entra nele.
#[tokio::test]
async fn log_de_eventos_nao_guarda_texto() {
    let dir = std::env::temp_dir().join(format!("s3-eventos-{}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    let eventos = dir.join("eventos.jsonl");
    let (audio, _) = sintetico(5, 15_000, 1, 16_000);
    let servidor = ServidorSimulado::iniciar(ConfigServidor::default()).await.unwrap();
    let params = Parametros::default();
    let mut cfg = ConfigCliente::new(params.url(&servidor.url_base()), 1);
    cfg.quadro_ms = 20;
    cfg.velocidade = 20.0;
    cfg.saida_eventos = Some(eventos.clone());
    // a transcrição, quando pedida, vai para um arquivo separado
    let transcricao = dir.join("transcricao.jsonl");
    cfg.saida_transcricao = Some(transcricao.clone());
    let rel = executar(cfg, audio).await.unwrap();
    assert!(!rel.finais.is_empty());
    let log = std::fs::read_to_string(&eventos).unwrap();
    assert!(log.lines().count() > 0);
    // o simulado nomeia cada palavra "nivelN": nada disso pode aparecer no log
    assert!(!log.contains("nivel"), "texto transcrito no log de eventos");
    assert!(!log.contains("\"texto\""), "campo de texto no log de eventos");
    for linha in log.lines() {
        let v: serde_json::Value = serde_json::from_str(linha).unwrap();
        assert!(
            v.get("palavras").and_then(|p| p.as_u64()).is_some(),
            "palavras deve ser uma contagem: {linha}"
        );
    }
    let texto = std::fs::read_to_string(&transcricao).unwrap();
    assert_eq!(texto.lines().count(), rel.finais.len());
    assert!(texto.contains("nivel"));
    let _ = std::fs::remove_dir_all(&dir);
}
