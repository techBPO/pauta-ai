//! Spike S3 do Pauta: Deepgram streaming (Nova-3, pt-BR).
//!
//! - [`reconexao`]: lógica pura (backoff, buffer de reenvio, offset e deduplicação dos finais);
//! - [`protocolo`]: parâmetros e mensagens do `/v1/listen`;
//! - [`cliente`]: transmissão em tempo real com queda e reconexão;
//! - [`simulado`]: servidor local que imita o Deepgram, para testar sem conta nem chave;
//! - [`audio`] e [`avaliacao`]: WAV, amostra sintética e conferência contra a referência.
pub mod audio;
pub mod avaliacao;
pub mod cliente;
pub mod protocolo;
pub mod reconexao;
pub mod simulado;

/// Instala o provedor de criptografia do rustls (ring). Pode ser chamada mais de uma vez.
///
/// O rustls 0.23.48 marcou o provedor ring como obsoleto por não ter troca de chaves pós-quântica;
/// o aws-lc-rs exige cmake/NASM no Windows. Para o spike, ring basta (TLS 1.3 com X25519); a
/// escolha do provedor fica para o marco do produto.
#[allow(deprecated)]
pub fn instalar_tls() {
    let _ = rustls::crypto::ring::default_provider().install_default();
}

/// Converte "60s", "1500ms", "2m" ou "1m30s" em milissegundos.
pub fn duracao_ms(texto: &str) -> Option<u64> {
    let t = texto.trim();
    if let Some(n) = t.strip_suffix("ms") {
        return n.trim().parse().ok();
    }
    let mut total = 0u64;
    let mut num = String::new();
    let mut algum = false;
    for ch in t.chars() {
        match ch {
            '0'..='9' => num.push(ch),
            'm' | 's' | 'h' => {
                let n: u64 = num.parse().ok()?;
                num.clear();
                total += n * match ch {
                    'h' => 3_600_000,
                    'm' => 60_000,
                    _ => 1_000,
                };
                algum = true;
            }
            _ => return None,
        }
    }
    if !num.is_empty() {
        return None;
    }
    algum.then_some(total)
}

#[cfg(test)]
mod testes {
    use super::duracao_ms;

    #[test]
    fn duracoes() {
        assert_eq!(duracao_ms("60s"), Some(60_000));
        assert_eq!(duracao_ms("1500ms"), Some(1_500));
        assert_eq!(duracao_ms("2m"), Some(120_000));
        assert_eq!(duracao_ms("1m30s"), Some(90_000));
        assert_eq!(duracao_ms("60"), None);
        assert_eq!(duracao_ms("x"), None);
    }
}
