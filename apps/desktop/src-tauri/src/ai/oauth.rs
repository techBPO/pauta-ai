//! Fluxo OAuth "Sign in with ChatGPT" para apps open source (SIWC OSS, Spec 004 — R2.1).
//!
//! - PKCE S256 (`client_id=dynamic_agent_client`), `state`, `nonce`, callback em loopback
//!   `http://127.0.0.1:1455/auth/callback`.
//! - Nunca lê `~/.codex/auth.json` nem credenciais de outros aplicativos.

use std::sync::Mutex;

use sha2::{Digest, Sha256};

use crate::secrets::{CodexCredentials, SecretStore};

pub const SIWC_CLIENT_ID: &str = "dynamic_agent_client";
pub const SIWC_ISSUER: &str = "https://auth.openai.com";
pub const SIWC_AUTHORIZE_URL: &str = "https://auth.openai.com/api/accounts/authorize";
pub const SIWC_TOKEN_URL: &str = "https://auth.openai.com/api/accounts/oauth/token";
pub const SIWC_JWKS_URL: &str = "https://auth.openai.com/.well-known/jwks.json";
pub const SIWC_RESOURCE: &str = "https://api.openai.com/v1";
pub const SIWC_REDIRECT_URI: &str = "http://127.0.0.1:1455/auth/callback";
pub const SIWC_MANAGE_USAGE_URL: &str = "https://chatgpt.com/#settings/Account";
pub const SIWC_SCOPE: &str =
    "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct";

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum OAuthError {
    #[error("parâmetro state inválido no retorno do login")]
    StateMismatch,
    #[error("claim nonce do id_token inválida no retorno do login")]
    NonceMismatch,
    #[error("assinatura ou claims do id_token inválidas")]
    InvalidIdToken,
    #[error("login recusado ou cancelado pelo usuário")]
    AccessDenied,
    #[error("retorno do login inválido")]
    InvalidCallback,
    #[error("falha ao trocar ou renovar o token OAuth")]
    TokenExchangeFailed,
    #[error("tempo esgotado aguardando o login no navegador")]
    Timeout,
}

impl OAuthError {
    pub fn code(&self) -> &'static str {
        match self {
            OAuthError::StateMismatch => "oauth_state_mismatch",
            OAuthError::NonceMismatch => "oauth_nonce_mismatch",
            OAuthError::InvalidIdToken => "oauth_invalid_id_token",
            OAuthError::AccessDenied => "oauth_access_denied",
            OAuthError::InvalidCallback => "oauth_invalid_callback",
            OAuthError::TokenExchangeFailed => "oauth_token_exchange_failed",
            OAuthError::Timeout => "oauth_timeout",
        }
    }
}

/// Serializa mudanças de sessão e separa a renovação de token das operações no cofre.
#[derive(Default)]
pub struct CodexSessionGate {
    generation: Mutex<u64>,
    refresh: Mutex<()>,
}

impl CodexSessionGate {
    pub fn generation(&self) -> u64 {
        *self.generation.lock().unwrap_or_else(|e| e.into_inner())
    }

    pub fn disconnect(&self, secrets: &dyn SecretStore) -> Result<(), OAuthError> {
        let mut generation = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        secrets
            .delete_codex_credentials()
            .map_err(|_| OAuthError::TokenExchangeFailed)?;
        *generation = generation.wrapping_add(1);
        Ok(())
    }

    pub fn connect(
        &self,
        secrets: &dyn SecretStore,
        expected: u64,
        credentials: &CodexCredentials,
    ) -> Result<(), OAuthError> {
        let mut generation = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        if *generation != expected {
            return Err(OAuthError::AccessDenied);
        }
        secrets
            .set_codex_credentials(credentials)
            .map_err(|_| OAuthError::TokenExchangeFailed)?;
        *generation = generation.wrapping_add(1);
        Ok(())
    }

    pub fn ready(
        &self,
        secrets: &dyn SecretStore,
        expected: u64,
        now_ms: u64,
        refresh: impl FnOnce(&CodexCredentials) -> Result<CodexCredentials, OAuthError>,
    ) -> Result<CodexCredentials, OAuthError> {
        let _flight = self.refresh.lock().unwrap_or_else(|e| e.into_inner());
        let credentials = {
            let generation = self.generation.lock().unwrap_or_else(|e| e.into_inner());
            if *generation != expected {
                return Err(OAuthError::AccessDenied);
            }
            secrets
                .get_codex_credentials()
                .map_err(|_| OAuthError::TokenExchangeFailed)?
                .ok_or(OAuthError::AccessDenied)?
        };
        if !is_token_expired(&credentials, now_ms) {
            return Ok(credentials);
        }
        let credentials = refresh(&credentials)?;
        let generation = self.generation.lock().unwrap_or_else(|e| e.into_inner());
        if *generation != expected {
            return Err(OAuthError::AccessDenied);
        }
        secrets
            .set_codex_credentials(&credentials)
            .map_err(|_| OAuthError::TokenExchangeFailed)?;
        Ok(credentials)
    }
}

/// Base64URL sem padding (RFC 7636 / PKCE).
pub fn base64url_encode(input: &[u8]) -> String {
    const TABLE: &[u8; 64] = b"ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_";
    let mut out = String::with_capacity(input.len().div_ceil(3) * 4);
    for chunk in input.chunks(3) {
        let b0 = u32::from(chunk[0]);
        let b1 = if chunk.len() > 1 {
            u32::from(chunk[1])
        } else {
            0
        };
        let b2 = if chunk.len() > 2 {
            u32::from(chunk[2])
        } else {
            0
        };
        let n = (b0 << 16) | (b1 << 8) | b2;
        out.push(TABLE[((n >> 18) & 0x3F) as usize] as char);
        out.push(TABLE[((n >> 12) & 0x3F) as usize] as char);
        if chunk.len() > 1 {
            out.push(TABLE[((n >> 6) & 0x3F) as usize] as char);
        }
        if chunk.len() > 2 {
            out.push(TABLE[(n & 0x3F) as usize] as char);
        }
    }
    out
}

pub fn generate_pkce_verifier() -> String {
    let mut bytes = [0u8; 32];
    let u1 = uuid::Uuid::now_v7();
    let u2 = uuid::Uuid::now_v7();
    bytes[..16].copy_from_slice(u1.as_bytes());
    bytes[16..].copy_from_slice(u2.as_bytes());
    // Mistura com SHA-256 + timestamp para evitar previsibilidade de UUIDv7.
    let mut hasher = Sha256::new();
    hasher.update(bytes);
    hasher.update(
        std::time::SystemTime::now()
            .duration_since(std::time::UNIX_EPOCH)
            .map(|d| d.as_nanos().to_le_bytes())
            .unwrap_or([0; 16]),
    );
    let digest = hasher.finalize();
    base64url_encode(&digest)
}

pub fn compute_s256_challenge(verifier: &str) -> String {
    let digest = Sha256::digest(verifier.as_bytes());
    base64url_encode(&digest)
}

fn percent_encode(v: &str) -> String {
    v.bytes()
        .map(|b| match b {
            b'A'..=b'Z' | b'a'..=b'z' | b'0'..=b'9' | b'-' | b'_' | b'.' | b'~' => {
                (b as char).to_string()
            }
            _ => format!("%{b:02X}"),
        })
        .collect()
}

pub fn build_siwc_authorize_url(
    state: &str,
    nonce: &str,
    code_challenge: &str,
    ext_agent_host_id: &str,
) -> String {
    let params = [
        ("response_type", "code"),
        ("client_id", SIWC_CLIENT_ID),
        ("redirect_uri", SIWC_REDIRECT_URI),
        ("scope", SIWC_SCOPE),
        ("resource", SIWC_RESOURCE),
        ("state", state),
        ("nonce", nonce),
        ("code_challenge", code_challenge),
        ("code_challenge_method", "S256"),
        ("agent_name_hint", "Pauta"),
        ("ext_agent_host_id", ext_agent_host_id),
    ];
    let query = params
        .iter()
        .map(|(k, v)| format!("{k}={}", percent_encode(v)))
        .collect::<Vec<_>>()
        .join("&");
    format!("{SIWC_AUTHORIZE_URL}?{query}")
}

fn percent_decode(s: &str) -> String {
    let bytes = s.as_bytes();
    let mut out = Vec::with_capacity(bytes.len());
    let mut i = 0;
    while i < bytes.len() {
        if bytes[i] == b'+' {
            out.push(b' ');
            i += 1;
        } else if bytes[i] == b'%' && i + 2 < bytes.len() {
            let hex = std::str::from_utf8(&bytes[i + 1..i + 3]).unwrap_or("");
            if let Ok(val) = u8::from_str_radix(hex, 16) {
                out.push(val);
                i += 3;
                continue;
            }
            out.push(bytes[i]);
            i += 1;
        } else {
            out.push(bytes[i]);
            i += 1;
        }
    }
    String::from_utf8_lossy(&out).into_owned()
}

#[derive(Debug, Clone, PartialEq, Eq)]
pub struct OAuthCallback {
    pub code: String,
    pub client_id: String,
}

/// Extrai `code` e o `client_id` dinâmico emitido (`oaiapp_...`) do callback loopback validando `state`.
pub fn parse_oauth_callback(
    request_target: &str,
    expected_state: &str,
) -> Result<OAuthCallback, OAuthError> {
    let Some((path, query)) = request_target.split_once('?') else {
        return Err(OAuthError::InvalidCallback);
    };
    if path != "/auth/callback" {
        return Err(OAuthError::InvalidCallback);
    }
    let mut code: Option<String> = None;
    let mut client_id: Option<String> = None;
    let mut state: Option<String> = None;
    let mut err: Option<String> = None;
    for pair in query.split('&') {
        if let Some((k, v)) = pair.split_once('=') {
            let val = percent_decode(v);
            match k {
                "code" => code = Some(val),
                "client_id" => client_id = Some(val),
                "state" => state = Some(val),
                "error" => err = Some(val),
                _ => {}
            }
        }
    }
    if err.is_some() {
        return Err(OAuthError::AccessDenied);
    }
    if state.as_deref() != Some(expected_state) {
        return Err(OAuthError::StateMismatch);
    }
    let code = code
        .filter(|c| !c.trim().is_empty())
        .ok_or(OAuthError::InvalidCallback)?;
    let client_id = client_id
        .filter(|cid| !cid.trim().is_empty() && cid != SIWC_CLIENT_ID)
        .ok_or(OAuthError::InvalidCallback)?;
    Ok(OAuthCallback { code, client_id })
}

/// Decodifica Base64URL sem padding (header, payload, assinatura e JWK de JWT).
pub fn base64url_decode(input: &str) -> Result<Vec<u8>, OAuthError> {
    if input.is_empty() {
        return Err(OAuthError::InvalidIdToken);
    }
    let mut vals = Vec::with_capacity(input.len());
    for b in input.bytes() {
        let v = match b {
            b'A'..=b'Z' => b - b'A',
            b'a'..=b'z' => b - b'a' + 26,
            b'0'..=b'9' => b - b'0' + 52,
            b'-' => 62,
            b'_' => 63,
            b'=' => continue,
            _ => return Err(OAuthError::InvalidIdToken),
        };
        vals.push(v);
    }
    let mut out = Vec::with_capacity(vals.len() * 3 / 4);
    for chunk in vals.chunks(4) {
        if chunk.len() < 2 {
            return Err(OAuthError::InvalidIdToken);
        }
        out.push((chunk[0] << 2) | (chunk[1] >> 4));
        if chunk.len() > 2 {
            out.push((chunk[1] << 4) | (chunk[2] >> 2));
        }
        if chunk.len() > 3 {
            out.push((chunk[2] << 6) | chunk[3]);
        }
    }
    Ok(out)
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct JwkKey {
    pub kty: String,
    #[serde(default)]
    pub kid: Option<String>,
    #[serde(rename = "use", default)]
    pub key_use: Option<String>,
    #[serde(default)]
    pub alg: Option<String>,
    #[serde(default)]
    pub n: Option<String>,
    #[serde(default)]
    pub e: Option<String>,
}

#[derive(Debug, Clone, serde::Deserialize)]
pub struct JwksDocument {
    pub keys: Vec<JwkKey>,
}

#[derive(serde::Deserialize)]
struct JwtHeader {
    alg: String,
    #[serde(default)]
    kid: Option<String>,
}

#[derive(serde::Deserialize)]
#[serde(untagged)]
enum AudClaim {
    One(String),
    Many(Vec<String>),
}

impl AudClaim {
    fn validate(
        &self,
        expected_client_id: &str,
        trusted_extra_audiences: &[&str],
        azp: Option<&str>,
    ) -> bool {
        // OIDC Core §3.1.3.7 (#5): se `azp` estiver presente, deve ser exatamente o client_id do fluxo.
        if let Some(azp_val) = azp
            && azp_val != expected_client_id
        {
            return false;
        }
        match self {
            AudClaim::One(s) => s == expected_client_id,
            AudClaim::Many(list) => {
                // OIDC Core §3.1.3.7 (#3/#4):
                // - `aud` deve conter o `expected_client_id`;
                // - nenhum elemento pode ficar fora da lista confiável;
                // - múltiplas audiências exigem `azp == expected_client_id`.
                if list.is_empty() || !list.iter().any(|s| s == expected_client_id) {
                    return false;
                }
                if !list.iter().all(|s| {
                    s == expected_client_id || trusted_extra_audiences.contains(&s.as_str())
                }) {
                    return false;
                }
                if list.len() > 1 && azp != Some(expected_client_id) {
                    return false;
                }
                true
            }
        }
    }
}

#[derive(serde::Deserialize)]
struct IdTokenClaims {
    #[serde(default)]
    iss: Option<String>,
    #[serde(default)]
    aud: Option<AudClaim>,
    #[serde(default)]
    azp: Option<String>,
    #[serde(default)]
    nonce: Option<String>,
    #[serde(default)]
    exp: Option<u64>,
    #[serde(default)]
    nbf: Option<u64>,
    #[serde(default)]
    email: Option<String>,
}

/// Emissor OIDC exato do OpenAI Auth (rejeita spoofing por prefixo).
pub fn is_valid_siwc_issuer(iss: &str) -> bool {
    iss == SIWC_ISSUER
}

fn select_rsa_jwk<'a>(jwks: &'a JwksDocument, kid: Option<&str>) -> Option<&'a JwkKey> {
    let candidates: Vec<&JwkKey> = jwks
        .keys
        .iter()
        .filter(|k| {
            k.kty == "RSA"
                && k.key_use.as_deref().is_none_or(|u| u == "sig")
                && k.alg.as_deref().is_none_or(|a| a == "RS256")
                && k.n.is_some()
                && k.e.is_some()
        })
        .collect();
    if let Some(target_kid) = kid {
        candidates
            .into_iter()
            .find(|k| k.kid.as_deref() == Some(target_kid))
    } else if candidates.len() == 1 {
        Some(candidates[0])
    } else {
        None
    }
}

/// Valida assinatura criptográfica RS256 (JWKS), emissor exato (`iss`), audiência (`aud`),
/// janela temporal (`exp`/`nbf`) e `nonce` do `id_token` (OIDC Core 1.0 §3.1.3.7, R2.1).
pub fn validate_id_token(
    id_token: &str,
    expected_nonce: &str,
    expected_client_id: &str,
    trusted_extra_audiences: &[&str],
    now_secs: u64,
    jwks: &JwksDocument,
) -> Result<Option<String>, OAuthError> {
    let mut parts = id_token.split('.');
    let header_b64 = parts.next().ok_or(OAuthError::InvalidIdToken)?;
    let payload_b64 = parts.next().ok_or(OAuthError::InvalidIdToken)?;
    let sig_b64 = parts.next().ok_or(OAuthError::InvalidIdToken)?;
    if parts.next().is_some()
        || header_b64.is_empty()
        || payload_b64.is_empty()
        || sig_b64.is_empty()
    {
        return Err(OAuthError::InvalidIdToken);
    }

    let header_bytes = base64url_decode(header_b64)?;
    let header: JwtHeader =
        serde_json::from_slice(&header_bytes).map_err(|_| OAuthError::InvalidIdToken)?;
    if header.alg != "RS256" {
        return Err(OAuthError::InvalidIdToken);
    }

    let jwk = select_rsa_jwk(jwks, header.kid.as_deref()).ok_or(OAuthError::InvalidIdToken)?;
    let n_bytes = base64url_decode(jwk.n.as_deref().ok_or(OAuthError::InvalidIdToken)?)?;
    let e_bytes = base64url_decode(jwk.e.as_deref().ok_or(OAuthError::InvalidIdToken)?)?;
    let sig_bytes = base64url_decode(sig_b64)?;

    let signing_input = format!("{header_b64}.{payload_b64}");
    let public_key = ring::signature::RsaPublicKeyComponents {
        n: &n_bytes,
        e: &e_bytes,
    };
    public_key
        .verify(
            &ring::signature::RSA_PKCS1_2048_8192_SHA256,
            signing_input.as_bytes(),
            &sig_bytes,
        )
        .map_err(|_| OAuthError::InvalidIdToken)?;

    let payload_bytes = base64url_decode(payload_b64)?;
    let claims: IdTokenClaims =
        serde_json::from_slice(&payload_bytes).map_err(|_| OAuthError::InvalidIdToken)?;

    if !claims.iss.as_deref().is_some_and(is_valid_siwc_issuer) {
        return Err(OAuthError::InvalidIdToken);
    }
    if !claims.aud.as_ref().is_some_and(|aud| {
        aud.validate(
            expected_client_id,
            trusted_extra_audiences,
            claims.azp.as_deref(),
        )
    }) {
        return Err(OAuthError::InvalidIdToken);
    }
    let exp = claims.exp.ok_or(OAuthError::InvalidIdToken)?;
    // Tolerância de 60 s para skew de relógio.
    if exp.saturating_add(60) < now_secs {
        return Err(OAuthError::InvalidIdToken);
    }
    if let Some(nbf) = claims.nbf
        && nbf > now_secs.saturating_add(60)
    {
        return Err(OAuthError::InvalidIdToken);
    }
    if claims.nonce.as_deref() != Some(expected_nonce) {
        return Err(OAuthError::NonceMismatch);
    }
    Ok(claims.email)
}

/// Margem de segurança de 60 s antes da expiração real do token.
pub fn is_token_expired(creds: &CodexCredentials, now_ms: u64) -> bool {
    now_ms.saturating_add(60_000) >= creds.expires_at_ms
}

#[cfg(windows)]
fn zero_string_volatile(s: &mut String) {
    unsafe {
        for b in s.as_bytes_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    s.clear();
}

#[cfg(windows)]
#[derive(serde::Deserialize)]
struct TokenEndpointResponse {
    access_token: String,
    #[serde(default)]
    refresh_token: Option<String>,
    #[serde(default)]
    id_token: Option<String>,
    #[serde(default)]
    expires_in: Option<u64>,
}

#[cfg(windows)]
fn fetch_siwc_jwks() -> Result<JwksDocument, OAuthError> {
    let resp = ureq::get(SIWC_JWKS_URL)
        .call()
        .map_err(|_| OAuthError::InvalidIdToken)?;
    let raw = resp
        .into_body()
        .read_to_string()
        .map_err(|_| OAuthError::InvalidIdToken)?;
    serde_json::from_str::<JwksDocument>(&raw).map_err(|_| OAuthError::InvalidIdToken)
}

#[cfg(windows)]
pub fn exchange_code_for_tokens(
    client_id: &str,
    code: &str,
    code_verifier: &str,
    expected_nonce: &str,
    ext_agent_host_id: &str,
) -> Result<CodexCredentials, OAuthError> {
    let form = [
        ("grant_type", "authorization_code"),
        ("client_id", client_id),
        ("redirect_uri", SIWC_REDIRECT_URI),
        ("code", code),
        ("code_verifier", code_verifier),
        ("resource", SIWC_RESOURCE),
    ];
    let resp = ureq::post(SIWC_TOKEN_URL)
        .header("accept", "application/json")
        .send_form(form)
        .map_err(|_| OAuthError::TokenExchangeFailed)?;
    let mut raw = resp
        .into_body()
        .read_to_string()
        .map_err(|_| OAuthError::TokenExchangeFailed)?;
    let parsed = serde_json::from_str::<TokenEndpointResponse>(&raw);
    zero_string_volatile(&mut raw);
    let body = parsed.map_err(|_| OAuthError::TokenExchangeFailed)?;

    let id_token = body.id_token.as_deref().ok_or(OAuthError::InvalidIdToken)?;
    let jwks = fetch_siwc_jwks()?;
    let now_secs = crate::storage::now_ms() / 1000;
    let email_label = validate_id_token(id_token, expected_nonce, client_id, &[], now_secs, &jwks)?;

    let expires_in_ms = body.expires_in.unwrap_or(3600).saturating_mul(1000);
    Ok(CodexCredentials {
        access_token: body.access_token,
        refresh_token: body.refresh_token,
        expires_at_ms: crate::storage::now_ms().saturating_add(expires_in_ms),
        client_id: client_id.to_owned(),
        ext_agent_host_id: ext_agent_host_id.to_owned(),
        account_label: email_label.or_else(|| Some("ChatGPT plan".to_owned())),
    })
}

#[cfg(windows)]
pub fn refresh_codex_token(creds: &CodexCredentials) -> Result<CodexCredentials, OAuthError> {
    let Some(ref rt) = creds.refresh_token else {
        return Err(OAuthError::TokenExchangeFailed);
    };
    let form = [
        ("grant_type", "refresh_token"),
        ("client_id", creds.client_id.as_str()),
        ("refresh_token", rt.as_str()),
        ("resource", SIWC_RESOURCE),
    ];
    let resp = ureq::post(SIWC_TOKEN_URL)
        .header("accept", "application/json")
        .send_form(form)
        .map_err(|_| OAuthError::TokenExchangeFailed)?;
    let mut raw = resp
        .into_body()
        .read_to_string()
        .map_err(|_| OAuthError::TokenExchangeFailed)?;
    let parsed = serde_json::from_str::<TokenEndpointResponse>(&raw);
    zero_string_volatile(&mut raw);
    let body = parsed.map_err(|_| OAuthError::TokenExchangeFailed)?;
    let expires_in_ms = body.expires_in.unwrap_or(3600).saturating_mul(1000);
    Ok(CodexCredentials {
        access_token: body.access_token,
        refresh_token: body.refresh_token.or_else(|| creds.refresh_token.clone()),
        expires_at_ms: crate::storage::now_ms().saturating_add(expires_in_ms),
        client_id: creds.client_id.clone(),
        ext_agent_host_id: creds.ext_agent_host_id.clone(),
        account_label: creds.account_label.clone(),
    })
}
