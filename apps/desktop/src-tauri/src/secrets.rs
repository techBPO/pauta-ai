//! Cofre de credenciais do sistema operacional (Spec 003 — R2.1, Spec 004 — R2.1, INV-12).
//!
//! - No Windows, usa o Windows Credential Manager (`CredWriteW` / `CredReadW` /
//!   `CredDeleteW`), que cifra o segredo por usuário com DPAPI.
//! - Nos testes (e em plataformas sem cofre nativo), usa [`MemorySecretStore`].
//! - Nenhuma chave ou token é salvo em SQLite, JSON em disco ou logs; [`ApiKey`] e
//!   [`CodexCredentials`] ocultam os valores no `Debug` e zeram os buffers no `Drop`.

use std::sync::Mutex;

use serde::{Deserialize, Serialize};

#[derive(Debug, Clone, PartialEq, Eq, thiserror::Error)]
pub enum SecretError {
    #[error("a chave da API está vazia ou contém caracteres inválidos")]
    InvalidSecret,
    #[error("não foi possível acessar o cofre de credenciais do sistema")]
    VaultUnavailable,
}

impl SecretError {
    pub fn code(&self) -> &'static str {
        match self {
            SecretError::InvalidSecret => "invalid_api_key",
            SecretError::VaultUnavailable => "vault_unavailable",
        }
    }
}

fn zero_string(s: &mut String) {
    unsafe {
        for b in s.as_bytes_mut() {
            std::ptr::write_volatile(b, 0);
        }
    }
    s.clear();
}

/// Chave de API em memória. O `Debug` nunca expõe o conteúdo e o `Drop` zera o buffer.
#[derive(Clone, PartialEq, Eq)]
pub struct ApiKey(String);

impl ApiKey {
    pub fn parse(raw: &str) -> Result<Self, SecretError> {
        let trimmed = raw.trim();
        if trimmed.is_empty()
            || trimmed.len() > 2048
            || !trimmed.bytes().all(|b| (0x21..=0x7E).contains(&b))
        {
            return Err(SecretError::InvalidSecret);
        }
        Ok(Self(trimmed.to_owned()))
    }

    pub fn as_str(&self) -> &str {
        &self.0
    }
}

impl std::fmt::Debug for ApiKey {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("ApiKey(***)")
    }
}

impl Drop for ApiKey {
    fn drop(&mut self) {
        zero_string(&mut self.0);
    }
}

/// Credenciais OAuth SIWC OSS do Codex (Spec 004 — R2.1, INV-12).
/// O `Debug` nunca expõe tokens e o `Drop` zera os campos sensíveis em memória.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct CodexCredentials {
    pub access_token: String,
    pub refresh_token: Option<String>,
    pub expires_at_ms: u64,
    pub client_id: String,
    pub ext_agent_host_id: String,
    pub account_label: Option<String>,
}

impl std::fmt::Debug for CodexCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("CodexCredentials(***)")
    }
}

impl Drop for CodexCredentials {
    fn drop(&mut self) {
        zero_string(&mut self.access_token);
        if let Some(ref mut rt) = self.refresh_token {
            zero_string(rt);
        }
    }
}

/// Contrato do cofre de credenciais.
pub trait SecretStore: Send + Sync {
    fn set_deepgram_api_key(&self, raw: &str) -> Result<(), SecretError>;
    fn get_deepgram_api_key(&self) -> Result<Option<ApiKey>, SecretError>;
    fn has_deepgram_api_key(&self) -> Result<bool, SecretError> {
        Ok(self.get_deepgram_api_key()?.is_some())
    }
    fn delete_deepgram_api_key(&self) -> Result<(), SecretError>;

    fn set_codex_credentials(&self, creds: &CodexCredentials) -> Result<(), SecretError>;
    fn get_codex_credentials(&self) -> Result<Option<CodexCredentials>, SecretError>;
    fn delete_codex_credentials(&self) -> Result<(), SecretError>;
}

/// Cofre em memória (testes automatizados e ambientes sem cofre nativo).
#[derive(Default)]
pub struct MemorySecretStore {
    deepgram: Mutex<Option<ApiKey>>,
    codex: Mutex<Option<CodexCredentials>>,
}

impl MemorySecretStore {
    pub fn new() -> Self {
        Self::default()
    }
}

impl SecretStore for MemorySecretStore {
    fn set_deepgram_api_key(&self, raw: &str) -> Result<(), SecretError> {
        let key = ApiKey::parse(raw)?;
        let mut guard = self.deepgram.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(key);
        Ok(())
    }

    fn get_deepgram_api_key(&self) -> Result<Option<ApiKey>, SecretError> {
        let guard = self.deepgram.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.clone())
    }

    fn delete_deepgram_api_key(&self) -> Result<(), SecretError> {
        let mut guard = self.deepgram.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        Ok(())
    }

    fn set_codex_credentials(&self, creds: &CodexCredentials) -> Result<(), SecretError> {
        if creds.access_token.trim().is_empty() {
            return Err(SecretError::InvalidSecret);
        }
        let mut guard = self.codex.lock().unwrap_or_else(|e| e.into_inner());
        *guard = Some(creds.clone());
        Ok(())
    }

    fn get_codex_credentials(&self) -> Result<Option<CodexCredentials>, SecretError> {
        let guard = self.codex.lock().unwrap_or_else(|e| e.into_inner());
        Ok(guard.clone())
    }

    fn delete_codex_credentials(&self) -> Result<(), SecretError> {
        let mut guard = self.codex.lock().unwrap_or_else(|e| e.into_inner());
        *guard = None;
        Ok(())
    }
}

/// Cofre nativo do Windows (Windows Credential Manager / DPAPI).
#[cfg(windows)]
pub struct WindowsCredentialStore {
    target_name: String,
    codex_target_name: String,
}

#[cfg(windows)]
impl Default for WindowsCredentialStore {
    fn default() -> Self {
        Self::new("Pauta/deepgram_api_key")
    }
}

#[cfg(windows)]
impl WindowsCredentialStore {
    pub fn new(target_name: impl Into<String>) -> Self {
        Self {
            target_name: target_name.into(),
            codex_target_name: "Pauta/codex_oauth_credentials".into(),
        }
    }

    fn encode_utf16(s: &str) -> Vec<u16> {
        s.encode_utf16().chain(std::iter::once(0)).collect()
    }

    fn write_blob(target_name: &str, user_name: &str, bytes: &[u8]) -> Result<(), SecretError> {
        use windows::Win32::Security::Credentials::{
            CRED_PERSIST_LOCAL_MACHINE, CRED_TYPE_GENERIC, CREDENTIALW, CredWriteW,
        };
        use windows::core::PWSTR;

        let mut target = Self::encode_utf16(target_name);
        let mut user = Self::encode_utf16(user_name);
        let mut blob = bytes.to_vec();

        let cred = CREDENTIALW {
            Type: CRED_TYPE_GENERIC,
            TargetName: PWSTR(target.as_mut_ptr()),
            CredentialBlobSize: u32::try_from(blob.len())
                .map_err(|_| SecretError::InvalidSecret)?,
            CredentialBlob: blob.as_mut_ptr(),
            Persist: CRED_PERSIST_LOCAL_MACHINE,
            UserName: PWSTR(user.as_mut_ptr()),
            ..Default::default()
        };

        let result = unsafe { CredWriteW(&cred, 0) };
        for b in &mut blob {
            unsafe { std::ptr::write_volatile(b, 0) };
        }
        result.map_err(|_| SecretError::VaultUnavailable)
    }

    fn read_string(target_name: &str) -> Result<Option<String>, SecretError> {
        use windows::Win32::Foundation::ERROR_NOT_FOUND;
        use windows::Win32::Security::Credentials::{
            CRED_TYPE_GENERIC, CREDENTIALW, CredFree, CredReadW,
        };
        use windows::core::PCWSTR;

        let target = Self::encode_utf16(target_name);
        let mut cred_ptr: *mut CREDENTIALW = std::ptr::null_mut();
        let res = unsafe {
            CredReadW(
                PCWSTR(target.as_ptr()),
                CRED_TYPE_GENERIC,
                Some(0),
                &mut cred_ptr,
            )
        };
        if let Err(err) = res {
            if err.code() == ERROR_NOT_FOUND.to_hresult() {
                return Ok(None);
            }
            return Err(SecretError::VaultUnavailable);
        }
        if cred_ptr.is_null() {
            return Ok(None);
        }
        unsafe {
            let cred = &*cred_ptr;
            let res = if cred.CredentialBlob.is_null() || cred.CredentialBlobSize == 0 {
                Ok(None)
            } else {
                let len = cred.CredentialBlobSize as usize;
                let slice = std::slice::from_raw_parts(cred.CredentialBlob, len);
                let parsed = match std::str::from_utf8(slice) {
                    Ok(s) => Ok(Some(s.to_owned())),
                    Err(_) => Err(SecretError::VaultUnavailable),
                };
                for i in 0..len {
                    std::ptr::write_volatile(cred.CredentialBlob.add(i), 0);
                }
                parsed
            };
            CredFree(cred_ptr.cast());
            res
        }
    }

    fn delete_target(target_name: &str) -> Result<(), SecretError> {
        use windows::Win32::Foundation::ERROR_NOT_FOUND;
        use windows::Win32::Security::Credentials::{CRED_TYPE_GENERIC, CredDeleteW};
        use windows::core::PCWSTR;

        let target = Self::encode_utf16(target_name);
        match unsafe { CredDeleteW(PCWSTR(target.as_ptr()), CRED_TYPE_GENERIC, Some(0)) } {
            Ok(()) => Ok(()),
            Err(err) if err.code() == ERROR_NOT_FOUND.to_hresult() => Ok(()),
            Err(_) => Err(SecretError::VaultUnavailable),
        }
    }
}

#[cfg(windows)]
impl SecretStore for WindowsCredentialStore {
    fn set_deepgram_api_key(&self, raw: &str) -> Result<(), SecretError> {
        let key = ApiKey::parse(raw)?;
        Self::write_blob(&self.target_name, "pauta-deepgram", key.as_str().as_bytes())
    }

    fn get_deepgram_api_key(&self) -> Result<Option<ApiKey>, SecretError> {
        let Some(mut raw) = Self::read_string(&self.target_name)? else {
            return Ok(None);
        };
        let parsed = ApiKey::parse(&raw).map(Some);
        zero_string(&mut raw);
        parsed
    }

    fn delete_deepgram_api_key(&self) -> Result<(), SecretError> {
        Self::delete_target(&self.target_name)
    }

    fn set_codex_credentials(&self, creds: &CodexCredentials) -> Result<(), SecretError> {
        if creds.access_token.trim().is_empty() {
            return Err(SecretError::InvalidSecret);
        }
        let mut json = serde_json::to_string(creds).map_err(|_| SecretError::InvalidSecret)?;
        let res = Self::write_blob(&self.codex_target_name, "pauta-codex", json.as_bytes());
        zero_string(&mut json);
        res
    }

    fn get_codex_credentials(&self) -> Result<Option<CodexCredentials>, SecretError> {
        let Some(mut json) = Self::read_string(&self.codex_target_name)? else {
            return Ok(None);
        };
        let parsed = serde_json::from_str::<CodexCredentials>(&json)
            .map_err(|_| SecretError::VaultUnavailable);
        zero_string(&mut json);
        parsed.map(Some)
    }

    fn delete_codex_credentials(&self) -> Result<(), SecretError> {
        Self::delete_target(&self.codex_target_name)
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn api_key_oculta_valor_no_debug_e_rejeita_valores_invalidos() {
        let key = ApiKey::parse("  dg_secret_12345  ").expect("parse");
        assert_eq!(key.as_str(), "dg_secret_12345");
        assert_eq!(format!("{key:?}"), "ApiKey(***)");
        assert!(!format!("{key:?}").contains("dg_secret_12345"));

        assert_eq!(ApiKey::parse(""), Err(SecretError::InvalidSecret));
        assert_eq!(ApiKey::parse("   "), Err(SecretError::InvalidSecret));
        assert_eq!(
            ApiKey::parse("dg_secret\r\nX-Injected: 1"),
            Err(SecretError::InvalidSecret)
        );
        assert_eq!(
            ApiKey::parse("dg secret com espaco"),
            Err(SecretError::InvalidSecret)
        );
    }

    #[test]
    fn memory_secret_store_salva_le_e_remove_chave_e_codex() {
        let store = MemorySecretStore::new();
        assert!(!store.has_deepgram_api_key().expect("has"));
        assert_eq!(store.get_deepgram_api_key().expect("get"), None);

        store.set_deepgram_api_key("dg_test_key_abc").expect("set");
        assert!(store.has_deepgram_api_key().expect("has"));
        assert_eq!(
            store
                .get_deepgram_api_key()
                .expect("get")
                .expect("some")
                .as_str(),
            "dg_test_key_abc"
        );

        store.delete_deepgram_api_key().expect("delete");
        assert!(!store.has_deepgram_api_key().expect("has"));
        assert_eq!(store.get_deepgram_api_key().expect("get"), None);

        let creds = CodexCredentials {
            access_token: "tok_access_super_secret".into(),
            refresh_token: Some("tok_refresh_super_secret".into()),
            expires_at_ms: 9_999_999_999_000,
            client_id: "dynamic_agent_client".into(),
            ext_agent_host_id: "urn:uuid:00000000-0000-7000-8000-000000000001".into(),
            account_label: Some("Conta ChatGPT".into()),
        };
        assert_eq!(format!("{creds:?}"), "CodexCredentials(***)");
        assert!(!format!("{creds:?}").contains("tok_access_super_secret"));

        store.set_codex_credentials(&creds).expect("set codex");
        let loaded = store
            .get_codex_credentials()
            .expect("get codex")
            .expect("some");
        assert_eq!(loaded.access_token, "tok_access_super_secret");
        assert_eq!(loaded.account_label.as_deref(), Some("Conta ChatGPT"));

        store.delete_codex_credentials().expect("del codex");
        assert_eq!(store.get_codex_credentials().expect("get codex"), None);
    }
}
