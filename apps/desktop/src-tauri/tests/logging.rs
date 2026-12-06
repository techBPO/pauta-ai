//! INV-12: transcrições, notas e credenciais nunca aparecem nos logs estruturados.
//!
//! Por construção, o logger só aceita valores numéricos, booleanos e códigos
//! estáticos; estes testes cobrem as defesas em tempo de execução (chaves sensíveis,
//! nome de evento dinâmico, código com texto livre). O teste ponta a ponta, com uma
//! gravação inteira passando pelo logger, está em `tests/session.rs`.

use pauta_desktop::logging::{LogValue, Logger, is_sensitive_key};

fn linhas(f: impl FnOnce(&Logger)) -> Vec<serde_json::Value> {
    let (logger, sink) = Logger::memory();
    f(&logger);
    sink.lines()
        .iter()
        .map(|l| serde_json::from_str(l).expect("cada linha é um JSON"))
        .collect()
}

#[test]
fn evento_vira_uma_linha_json_com_nivel_evento_e_dados() {
    let l = linhas(|log| {
        log.info(
            "capture.gap_recorded",
            &[
                ("duration_ms", LogValue::U64(150)),
                ("source", LogValue::Code("system")),
            ],
        );
        log.warn("model.checksum_mismatch", &[]);
        log.error("stt.engine_failed", &[("exit_code", LogValue::I64(-1))]);
    });
    assert_eq!(l.len(), 3);
    assert_eq!(l[0]["level"], "info");
    assert_eq!(l[0]["event"], "capture.gap_recorded");
    assert_eq!(l[0]["data"]["duration_ms"], 150);
    assert_eq!(l[0]["data"]["source"], "system");
    assert!(l[0]["ts_ms"].as_u64().is_some());
    assert_eq!(l[1]["level"], "warn");
    assert_eq!(l[2]["data"]["exit_code"], -1);
}

#[test]
fn chaves_sensiveis_sao_redigidas_mesmo_com_valor_inofensivo() {
    for chave in [
        "text",
        "transcript",
        "transcriptText",
        "segment_text",
        "notes",
        "api_key",
        "apiKey",
        "authorization",
        "password",
        "refresh_token",
        "credentials",
        "cookie",
    ] {
        assert!(is_sensitive_key(chave), "{chave} deveria ser sensível");
    }
    for chave in [
        "duration_ms",
        "source",
        "window_count",
        "start_ms",
        "kind",
        "status",
    ] {
        assert!(!is_sensitive_key(chave), "{chave} não é sensível");
    }
    let l = linhas(|log| {
        log.info(
            "stt.window_done",
            &[
                ("transcript", LogValue::Code("ok")),
                ("api_key", LogValue::U64(42)),
            ],
        )
    });
    assert_eq!(l[0]["data"]["transcript"], "[REDACTED]");
    assert_eq!(l[0]["data"]["api_key"], "[REDACTED]");
}

#[test]
fn nome_de_evento_dinamico_nunca_e_emitido() {
    let fala = "vamos fechar o contrato amanhã";
    let leaked: &'static str = Box::leak(fala.to_string().into_boxed_str());
    let (logger, sink) = Logger::memory();
    logger.info(leaked, &[]);
    let saida = sink.lines().join("\n");
    assert!(!saida.contains("contrato"), "o texto vazou: {saida}");
    assert!(saida.contains("log.invalid_event"));
}

#[test]
fn codigo_com_texto_livre_e_redigido() {
    let fala: &'static str = Box::leak("senha do cliente é 1234".to_string().into_boxed_str());
    let l = linhas(|log| log.info("capture.started", &[("device", LogValue::Code(fala))]));
    assert_eq!(l[0]["data"]["device"], "[REDACTED]");
    let bruto = serde_json::to_string(&l).unwrap();
    assert!(!bruto.contains("senha") && !bruto.contains("1234"));
}

#[test]
fn numeros_nao_finitos_viram_null() {
    let l = linhas(|log| {
        log.info(
            "capture.level",
            &[("rms_dbfs", LogValue::F64(f64::NEG_INFINITY))],
        )
    });
    assert!(l[0]["data"]["rms_dbfs"].is_null());
}
