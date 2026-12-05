//! Testes unitários da lógica pura de reconexão, pela interface pública.
//! Todos os valores esperados foram calculados à mão a partir do exemplo descrito em cada teste.

use deepgram_streaming::reconexao::{
    Backoff, Evento, Montador, MotivoIgnorado, PalavraRel, Quadro, ResultadoRel, Transmissor,
};

fn palavra(texto: &str, inicio_s: f64, fim_s: f64) -> PalavraRel {
    PalavraRel { texto: texto.into(), inicio_s, fim_s, falante: None }
}

fn final_(
    conexao: u32,
    canal: usize,
    inicio_s: f64,
    duracao_s: f64,
    palavras: Vec<PalavraRel>,
) -> ResultadoRel {
    let transcricao = palavras.iter().map(|p| p.texto.as_str()).collect::<Vec<_>>().join(" ");
    ResultadoRel {
        conexao,
        canal,
        inicio_s,
        duracao_s,
        is_final: true,
        speech_final: true,
        transcricao,
        palavras,
    }
}

/// Quadro mono de 20 ms a 16 kHz (320 amostras) começando na amostra `inicio`.
fn quadro_20ms(inicio: u64) -> Quadro {
    Quadro { inicio, amostras: vec![0; 320] }
}

// ---------------------------------------------------------------- backoff

#[test]
fn backoff_dobra_ate_o_teto() {
    let b = Backoff { base_ms: 500, fator: 2.0, teto_ms: 8000 };
    assert_eq!(b.limite_ms(0), 500);
    assert_eq!(b.limite_ms(1), 1000);
    assert_eq!(b.limite_ms(3), 4000);
    assert_eq!(b.limite_ms(4), 8000);
    assert_eq!(b.limite_ms(10), 8000);
    assert_eq!(b.limite_ms(u32::MAX), 8000);
}

#[test]
fn backoff_com_jitter_fica_entre_metade_e_o_limite() {
    let b = Backoff { base_ms: 500, fator: 2.0, teto_ms: 8000 };
    // tentativa 2: limite 2000 ms; "equal jitter" = 1000 fixos + até 1000 sorteados
    assert_eq!(b.atraso_ms(2, 0.0), 1000);
    assert_eq!(b.atraso_ms(2, 0.5), 1500);
    assert_eq!(b.atraso_ms(2, 0.999), 1999);
    // no teto: 4000 + até 4000
    assert_eq!(b.atraso_ms(9, 0.25), 5000);
    // sorteio fora de [0, 1] é preso ao intervalo
    assert_eq!(b.atraso_ms(0, -3.0), 250);
    assert_eq!(b.atraso_ms(0, f64::NAN), 250);
}

// ---------------------------------------------------------------- transmissor

#[test]
fn transmissor_guarda_o_que_nao_foi_confirmado_e_retoma_do_primeiro_quadro_aberto() {
    let mut t = Transmissor::new(16_000, 1);
    for i in 0..5 {
        t.produzir(quadro_20ms(i * 320));
    }
    for _ in 0..5 {
        assert!(t.proximo().is_some());
    }
    assert!(t.proximo().is_none());
    assert_eq!(t.enviado_ate(), 1600); // 100 ms

    // final confirmado até 50 ms = amostra 800: saem os quadros que terminam em 320 e 640
    t.confirmar_ms(50.0);
    assert_eq!(t.pendente_amostras(), 1600 - 640);

    // mais dois quadros produzidos durante a queda, nunca enviados
    t.produzir(quadro_20ms(1600));
    t.produzir(quadro_20ms(1920));

    let r = t.reconectar();
    assert_eq!(r.offset_amostra, 640);
    assert_eq!(r.offset_ms, 40.0);
    assert_eq!(r.reenviar_amostras, 960); // 640..1600 já tinha ido na conexão anterior
    assert_eq!(r.acumulado_amostras, 640); // 1600..2240 nunca foi enviado

    // depois de reconectar, o envio recomeça no quadro aberto
    assert_eq!(t.proximo().map(|q| q.inicio), Some(640));
}

#[test]
fn transmissor_nao_descarta_quadro_ainda_nao_enviado() {
    let mut t = Transmissor::new(16_000, 1);
    t.produzir(quadro_20ms(0));
    t.produzir(quadro_20ms(320));
    assert!(t.proximo().is_some()); // só o primeiro saiu
    t.confirmar_ms(1000.0); // confirmação absurda além do enviado
    assert_eq!(t.proximo().map(|q| q.inicio), Some(320));
}

#[test]
fn transmissor_estereo_conta_amostras_por_canal() {
    let mut t = Transmissor::new(16_000, 2);
    t.produzir(Quadro { inicio: 0, amostras: vec![0; 640] }); // 320 por canal = 20 ms
    t.produzir(Quadro { inicio: 320, amostras: vec![0; 640] });
    assert_eq!(t.produzido_ate(), 640);
}

// ---------------------------------------------------------------- montador

#[test]
fn montador_soma_o_offset_da_conexao_aos_tempos() {
    let mut m = Montador::new(1);
    let c1 = m.nova_conexao(0.0);
    let ev = m.processar(&final_(c1, 0, 0.0, 1.5, vec![palavra("a", 0.1, 0.4), palavra("b", 0.6, 1.2)]));
    let Evento::Final(s) = ev else { panic!("esperava final: {ev:?}") };
    assert_eq!((s.start_ms, s.end_ms), (0, 1500));
    assert_eq!(m.fronteira_ms(0), 1500);

    // queda; nova conexão começa no quadro que contém 1500 ms → offset 1480 ms
    let c2 = m.nova_conexao(1480.0);
    // o Deepgram recomeça do zero: 0,05 s na conexão 2 = 1530 ms no áudio
    let ev = m.processar(&final_(c2, 0, 0.0, 2.0, vec![palavra("b", 0.0, 0.015), palavra("x", 0.05, 0.3)]));
    let Evento::Final(s) = ev else { panic!("esperava final: {ev:?}") };
    // "b" (1480–1495, meio em 1487,5 < 1500) já tinha saído; "x" (1530–1780) é novo
    assert_eq!(s.texto, "x");
    assert_eq!(s.palavras.len(), 1);
    assert_eq!((s.palavras[0].start_ms, s.palavras[0].end_ms), (1530, 1780));
    // o segmento começa onde o anterior terminou e vai até o fim da região (1480 + 2000)
    assert_eq!((s.start_ms, s.end_ms), (1500, 3480));
    assert_eq!(m.fronteira_ms(0), 3480);
}

#[test]
fn montador_descarta_final_inteiro_ja_emitido() {
    let mut m = Montador::new(1);
    let c1 = m.nova_conexao(0.0);
    m.processar(&final_(c1, 0, 0.0, 2.0, vec![palavra("um", 0.2, 0.5), palavra("dois", 1.0, 1.6)]));
    let c2 = m.nova_conexao(1000.0);
    // a conexão 2 reconhece de novo "dois" (1000–1600) numa região que termina em 1,0 s → 2000 ms
    let ev = m.processar(&final_(c2, 0, 0.0, 1.0, vec![palavra("dois", 0.0, 0.6)]));
    assert_eq!(ev, Evento::Duplicado { canal: 0, start_ms: 1000, end_ms: 2000, palavras: 1 });
}

#[test]
fn montador_ignora_resultado_de_conexao_antiga() {
    let mut m = Montador::new(1);
    let c1 = m.nova_conexao(0.0);
    let _c2 = m.nova_conexao(0.0);
    let ev = m.processar(&final_(c1, 0, 0.0, 1.0, vec![palavra("velho", 0.1, 0.5)]));
    assert_eq!(ev, Evento::Ignorado(MotivoIgnorado::ConexaoAntiga));
}

#[test]
fn montador_final_vazio_avanca_a_fronteira_sem_emitir() {
    let mut m = Montador::new(1);
    let c1 = m.nova_conexao(0.0);
    let ev = m.processar(&final_(c1, 0, 0.0, 3.0, vec![]));
    assert_eq!(ev, Evento::Ignorado(MotivoIgnorado::SemPalavras));
    assert_eq!(m.fronteira_ms(0), 3000);
    assert_eq!(m.confirmado_ms(), 3000.0);
}

#[test]
fn montador_multicanal_confirma_pelo_canal_mais_atrasado() {
    let mut m = Montador::new(2);
    let c1 = m.nova_conexao(0.0);
    m.processar(&final_(c1, 0, 0.0, 4.0, vec![palavra("mic", 1.0, 1.5)]));
    m.processar(&final_(c1, 1, 0.0, 2.5, vec![palavra("sis", 0.5, 1.0)]));
    assert_eq!(m.fronteira_ms(0), 4000);
    assert_eq!(m.fronteira_ms(1), 2500);
    assert_eq!(m.confirmado_ms(), 2500.0);
}

#[test]
fn montador_parcial_tambem_recebe_offset() {
    let mut m = Montador::new(1);
    let c = m.nova_conexao(10_000.0);
    let mut r = final_(c, 0, 0.5, 1.0, vec![palavra("oi", 0.6, 0.9)]);
    r.is_final = false;
    r.speech_final = false;
    let Evento::Parcial(s) = m.processar(&r) else { panic!("esperava parcial") };
    assert_eq!((s.start_ms, s.end_ms), (10_500, 11_500));
    assert!(!s.final_);
    // parcial não confirma nada (e abrir conexão também não)
    assert_eq!(m.fronteira_ms(0), 0);
}

#[test]
fn montador_registra_lacuna_quando_a_nova_conexao_pula_audio() {
    let mut m = Montador::new(1);
    let c1 = m.nova_conexao(0.0);
    m.processar(&final_(c1, 0, 0.0, 1.0, vec![palavra("a", 0.2, 0.6)]));
    // offset errado (2000 ms em vez de ≤ 1000): 1 s de áudio nunca foi transcrito
    let c2 = m.nova_conexao(2000.0);
    m.processar(&final_(c2, 0, 0.0, 1.0, vec![palavra("b", 0.2, 0.6)]));
    assert_eq!(m.lacunas().len(), 1);
    assert_eq!((m.lacunas()[0].de_ms, m.lacunas()[0].ate_ms), (1000, 2000));
}

#[test]
fn montador_rejeita_canal_inexistente() {
    let mut m = Montador::new(1);
    let c = m.nova_conexao(0.0);
    let ev = m.processar(&final_(c, 3, 0.0, 1.0, vec![palavra("x", 0.1, 0.2)]));
    assert_eq!(ev, Evento::Ignorado(MotivoIgnorado::CanalInvalido));
}
