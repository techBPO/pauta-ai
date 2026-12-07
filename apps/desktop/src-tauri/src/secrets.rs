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

/// Sessão autenticada da conta Pauta (Spec 005 — R4.1, INV-12).
/// Completamente isolada dos slots do Deepgram e do Codex; `Debug` oculta segredos
/// e `Drop` zera os buffers de token em memória.
#[derive(Clone, PartialEq, Eq, Serialize, Deserialize)]
pub struct PautaSessionCredentials {
    pub api_base_url: String,
    pub access_token: String,
    pub refresh_token: String,
    pub expires_at_ms: u64,
    pub user_id: String,
    pub user_email: String,
    pub user_name: String,
}

impl std::fmt::Debug for PautaSessionCredentials {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.write_str("PautaSessionCredentials(***)")
    }
}

impl Drop for PautaSessionCredentials {
    fn drop(&mut self) {
        zero_string(&mut self.access_token);
        zero_string(&mut self.refresh_token);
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

    fn set_pauta_session(&self, creds: &PautaSessionCredentials) -> Result<(), SecretError>;
    fn get_pauta_session(&self) -> Result<Option<PautaSessionCredentials>, SecretError>;
    fn delete_pauta_session(&self) -> Result<(), SecretError>;
}

/// Cofre em memória (testes automatizados e ambientes sem cofre nativo).
#[derive(Default)]
pub struct MemorySecretStore {
    deepgram: Mutex<Option<ApiKey>>,
    codex: Mutex<Option<CodexCredentials>>,
    pauta_session: Mutex<Option<PautaSessionCredentials>>,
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

    fn set_pauta_session(&self, creds: &PautaSessionCredentials) -> Result<(), SecretError> {
        if creds.access_token.trim().is_empty()
            || creds.refresh_token.trim().is_empty()
            || creds.api_base_url.trim().is_empty()
        {
            return Err(SecretError::InvalidSecret);
        }
        let mut guard = self
            .pauta_session
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = Some(creds.clone());
        Ok(())
    }

    fn get_pauta_session(&self) -> Result<Option<PautaSessionCredentials>, SecretError> {
        let guard = self
            .pauta_session
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        Ok(guard.clone())
    }

    fn delete_pauta_session(&self) -> Result<(), SecretError> {
        let mut guard = self
            .pauta_session
            .lock()
            .unwrap_or_else(|e| e.into_inner());
        *guard = None;
        Ok(())
    }
}

/// Cofre nativo do Windows (Windows Credential Manager / DPAPI).
#[cfg(windows)]
pub struct WindowsCredentialStore {
    target_name: String,
    codex: ChunkedSlotStore<WinCredBlobBackend>,
    pauta_session: ChunkedSlotStore<WinCredBlobBackend>,
}

#[cfg(windows)]
impl Default for WindowsCredentialStore {
    fn default() -> Self {
        Self::new("Pauta/deepgram_api_key")
    }
}

/// Limite seguro por entrada no Windows Credential Manager (`CRED_MAX_CREDENTIAL_BLOB_SIZE = 2560`).
pub const CRED_CHUNK_SIZE: usize = 2048;
pub const CRED_MAX_CHUNKS: usize = 16;

/// Divide um payload grande em fatias UTF-8/byte compatíveis com o limite de 2560 bytes do Credential Manager.
pub fn split_credential_chunks(bytes: &[u8]) -> Result<Vec<&[u8]>, SecretError> {
    if bytes.is_empty() {
        return Err(SecretError::InvalidSecret);
    }
    let chunks: Vec<&[u8]> = bytes.chunks(CRED_CHUNK_SIZE).collect();
    if chunks.len() > CRED_MAX_CHUNKS {
        return Err(SecretError::InvalidSecret);
    }
    Ok(chunks)
}

fn parse_v2_header(raw: &str) -> Option<(u8, usize)> {
    let rest = raw.strip_prefix("v2:")?;
    let (slot_str, count_str) = rest.split_once(':')?;
    let slot = slot_str.parse::<u8>().ok()?;
    if slot > 1 {
        return None;
    }
    let count = count_str.parse::<usize>().ok()?;
    if !(1..=CRED_MAX_CHUNKS).contains(&count) {
        return None;
    }
    Some((slot, count))
}

fn zero_bytes(buf: &mut [u8]) {
    for b in buf {
        unsafe {
            std::ptr::write_volatile(b, 0);
        }
    }
}

/// Backend de blobs chave-valor (abstrai o Credential Manager para permitir property tests de atomicidade/rollback).
pub trait BlobBackend: Send {
    fn write_blob(&mut self, target_name: &str, bytes: &[u8]) -> Result<(), SecretError>;
    fn read_bytes(&self, target_name: &str) -> Result<Option<Vec<u8>>, SecretError>;
    fn delete_target(&mut self, target_name: &str) -> Result<(), SecretError>;
}

/// Armazenamento atômico em 2 slots alternados (`#s0` / `#s1`), serializado por `Mutex` contra corridas.
pub struct ChunkedSlotStore<B: BlobBackend> {
    base_target: String,
    backend: Mutex<B>,
}

impl<B: BlobBackend> ChunkedSlotStore<B> {
    pub fn new(base_target: impl Into<String>, backend: B) -> Self {
        Self {
            base_target: base_target.into(),
            backend: Mutex::new(backend),
        }
    }

    fn read_string_locked(backend: &B, target_name: &str) -> Result<Option<String>, SecretError> {
        let Some(mut bytes) = backend.read_bytes(target_name)? else {
            return Ok(None);
        };
        let parsed = std::str::from_utf8(&bytes)
            .map(str::to_owned)
            .map_err(|_| SecretError::VaultUnavailable);
        zero_bytes(&mut bytes);
        parsed.map(Some)
    }

    pub fn set(&self, creds: &CodexCredentials) -> Result<(), SecretError> {
        if creds.access_token.trim().is_empty() {
            return Err(SecretError::InvalidSecret);
        }
        self.set_json(creds)
    }

    pub fn set_json<T: Serialize>(&self, value: &T) -> Result<(), SecretError> {
        let mut backend = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        let mut prev_header = Self::read_string_locked(&backend, &self.base_target)?;
        let active_slot = prev_header
            .as_deref()
            .and_then(|h| parse_v2_header(h.trim()))
            .map(|(slot, _)| slot);
        let next_slot: u8 = match active_slot {
            Some(0) => 1,
            _ => 0,
        };

        let mut json = serde_json::to_string(value).map_err(|_| SecretError::InvalidSecret)?;
        let write_res = match split_credential_chunks(json.as_bytes()) {
            Err(err) => Err(err),
            Ok(chunks) => {
                let mut written = 0usize;
                let mut stage_res = Ok(());
                for (idx, chunk) in chunks.iter().enumerate() {
                    let target = format!("{}#s{}#{idx}", self.base_target, next_slot);
                    if let Err(err) = backend.write_blob(&target, chunk) {
                        stage_res = Err(err);
                        break;
                    }
                    written += 1;
                }

                if let Err(write_err) = stage_res {
                    let mut final_err = write_err;
                    for idx in 0..written {
                        let target = format!("{}#s{}#{idx}", self.base_target, next_slot);
                        if let Err(del_err) = backend.delete_target(&target) {
                            final_err = del_err;
                        }
                    }
                    Err(final_err)
                } else {
                    let new_header = format!("v2:{next_slot}:{}", chunks.len());
                    match backend.write_blob(&self.base_target, new_header.as_bytes()) {
                        Err(hdr_err) => {
                            let mut final_err = hdr_err;
                            for idx in 0..written {
                                let target = format!("{}#s{}#{idx}", self.base_target, next_slot);
                                if let Err(del_err) = backend.delete_target(&target) {
                                    final_err = del_err;
                                }
                            }
                            Err(final_err)
                        }
                        Ok(()) => {
                            let mut cleanup_err: Option<SecretError> = None;
                            let inactive_slot = 1 - next_slot;
                            for idx in chunks.len()..CRED_MAX_CHUNKS {
                                let target = format!("{}#s{}#{idx}", self.base_target, next_slot);
                                if let Err(err) = backend.delete_target(&target)
                                    && cleanup_err.is_none()
                                {
                                    cleanup_err = Some(err);
                                }
                            }
                            for idx in 0..CRED_MAX_CHUNKS {
                                let inactive_target =
                                    format!("{}#s{}#{idx}", self.base_target, inactive_slot);
                                if let Err(err) = backend.delete_target(&inactive_target)
                                    && cleanup_err.is_none()
                                {
                                    cleanup_err = Some(err);
                                }
                                let legacy_target = format!("{}#{idx}", self.base_target);
                                if let Err(err) = backend.delete_target(&legacy_target)
                                    && cleanup_err.is_none()
                                {
                                    cleanup_err = Some(err);
                                }
                            }
                            match cleanup_err {
                                Some(err) => Err(err),
                                None => Ok(()),
                            }
                        }
                    }
                }
            }
        };
        zero_string(&mut json);
        if let Some(ref mut old_hdr) = prev_header {
            zero_string(old_hdr);
        }
        write_res
    }

    pub fn get(&self) -> Result<Option<CodexCredentials>, SecretError> {
        self.get_json()
    }

    pub fn get_json<T: for<'de> Deserialize<'de>>(&self) -> Result<Option<T>, SecretError> {
        let backend = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        let Some(mut header) = Self::read_string_locked(&backend, &self.base_target)? else {
            return Ok(None);
        };
        let parsed = if let Some((slot, count)) = parse_v2_header(header.trim()) {
            let mut combined: Vec<u8> = Vec::new();
            let mut read_res: Result<bool, SecretError> = Ok(true);
            for idx in 0..count {
                let target = format!("{}#s{}#{idx}", self.base_target, slot);
                match backend.read_bytes(&target) {
                    Ok(Some(mut part)) => {
                        combined.extend_from_slice(&part);
                        zero_bytes(&mut part);
                    }
                    Ok(None) => {
                        read_res = Ok(false);
                        break;
                    }
                    Err(err) => {
                        read_res = Err(err);
                        break;
                    }
                }
            }
            let res = match read_res {
                Ok(true) => serde_json::from_slice::<T>(&combined)
                    .map(Some)
                    .map_err(|_| SecretError::VaultUnavailable),
                Ok(false) => Ok(None),
                Err(err) => Err(err),
            };
            zero_bytes(&mut combined);
            res
        } else if let Ok(count) = header.trim().parse::<usize>()
            && (1..=CRED_MAX_CHUNKS).contains(&count)
        {
            let mut combined: Vec<u8> = Vec::new();
            let mut read_res: Result<bool, SecretError> = Ok(true);
            for idx in 0..count {
                let target = format!("{}#{idx}", self.base_target);
                match backend.read_bytes(&target) {
                    Ok(Some(mut part)) => {
                        combined.extend_from_slice(&part);
                        zero_bytes(&mut part);
                    }
                    Ok(None) => {
                        read_res = Ok(false);
                        break;
                    }
                    Err(err) => {
                        read_res = Err(err);
                        break;
                    }
                }
            }
            let res = match read_res {
                Ok(true) => serde_json::from_slice::<T>(&combined)
                    .map(Some)
                    .map_err(|_| SecretError::VaultUnavailable),
                Ok(false) => Ok(None),
                Err(err) => Err(err),
            };
            zero_bytes(&mut combined);
            res
        } else {
            serde_json::from_str::<T>(&header)
                .map(Some)
                .map_err(|_| SecretError::VaultUnavailable)
        };
        zero_string(&mut header);
        parsed
    }

    pub fn delete(&self) -> Result<(), SecretError> {
        let mut backend = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        let mut first_err: Option<SecretError> = None;
        if let Err(err) = backend.delete_target(&self.base_target)
            && first_err.is_none()
        {
            first_err = Some(err);
        }
        for slot in 0u8..=1 {
            for idx in 0..CRED_MAX_CHUNKS {
                let target = format!("{}#s{}#{idx}", self.base_target, slot);
                if let Err(err) = backend.delete_target(&target)
                    && first_err.is_none()
                {
                    first_err = Some(err);
                }
            }
        }
        for idx in 0..CRED_MAX_CHUNKS {
            let target = format!("{}#{idx}", self.base_target);
            if let Err(err) = backend.delete_target(&target)
                && first_err.is_none()
            {
                first_err = Some(err);
            }
        }
        match first_err {
            Some(err) => Err(err),
            None => Ok(()),
        }
    }

    pub fn inspect_backend<R>(&self, f: impl FnOnce(&B) -> R) -> R {
        let backend = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        f(&backend)
    }

    pub fn mutate_backend<R>(&self, f: impl FnOnce(&mut B) -> R) -> R {
        let mut backend = self.backend.lock().unwrap_or_else(|e| e.into_inner());
        f(&mut backend)
    }
}

#[cfg(windows)]
struct WinCredBlobBackend {
    user_name: &'static str,
}

#[cfg(windows)]
impl BlobBackend for WinCredBlobBackend {
    fn write_blob(&mut self, target_name: &str, bytes: &[u8]) -> Result<(), SecretError> {
        WindowsCredentialStore::write_blob(target_name, self.user_name, bytes)
    }

    fn read_bytes(&self, target_name: &str) -> Result<Option<Vec<u8>>, SecretError> {
        WindowsCredentialStore::read_bytes(target_name)
    }

    fn delete_target(&mut self, target_name: &str) -> Result<(), SecretError> {
        WindowsCredentialStore::delete_target(target_name)
    }
}

#[cfg(windows)]
impl WindowsCredentialStore {
    pub fn new(target_name: impl Into<String>) -> Self {
        Self {
            target_name: target_name.into(),
            codex: ChunkedSlotStore::new(
                "Pauta/codex_oauth_credentials",
                WinCredBlobBackend {
                    user_name: "pauta-codex",
                },
            ),
            pauta_session: ChunkedSlotStore::new(
                "Pauta/account_session",
                WinCredBlobBackend {
                    user_name: "pauta-account",
                },
            ),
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

    fn read_bytes(target_name: &str) -> Result<Option<Vec<u8>>, SecretError> {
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
                let out = slice.to_vec();
                for i in 0..len {
                    std::ptr::write_volatile(cred.CredentialBlob.add(i), 0);
                }
                Ok(Some(out))
            };
            CredFree(cred_ptr.cast());
            res
        }
    }

    fn read_string(target_name: &str) -> Result<Option<String>, SecretError> {
        let Some(mut bytes) = Self::read_bytes(target_name)? else {
            return Ok(None);
        };
        let parsed = std::str::from_utf8(&bytes)
            .map(str::to_owned)
            .map_err(|_| SecretError::VaultUnavailable);
        for b in &mut bytes {
            unsafe {
                std::ptr::write_volatile(b, 0);
            }
        }
        parsed.map(Some)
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
        self.codex.set(creds)
    }

    fn get_codex_credentials(&self) -> Result<Option<CodexCredentials>, SecretError> {
        self.codex.get()
    }

    fn delete_codex_credentials(&self) -> Result<(), SecretError> {
        self.codex.delete()
    }

    fn set_pauta_session(&self, creds: &PautaSessionCredentials) -> Result<(), SecretError> {
        if creds.access_token.trim().is_empty()
            || creds.refresh_token.trim().is_empty()
            || creds.api_base_url.trim().is_empty()
        {
            return Err(SecretError::InvalidSecret);
        }
        self.pauta_session.set_json(creds)
    }

    fn get_pauta_session(&self) -> Result<Option<PautaSessionCredentials>, SecretError> {
        self.pauta_session.get_json()
    }

    fn delete_pauta_session(&self) -> Result<(), SecretError> {
        self.pauta_session.delete()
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

        // Slot dedicado da conta Pauta é totalmente isolado de Deepgram e Codex (R4.1, INV-12).
        store.set_deepgram_api_key("dg_isolated_key").expect("dg");
        store.set_codex_credentials(&creds).expect("codex");
        let pauta = PautaSessionCredentials {
            api_base_url: "http://127.0.0.1:3001".into(),
            access_token: "pauta_jwt_super_secret".into(),
            refresh_token: "pauta_refresh_super_secret".into(),
            expires_at_ms: 9_999_999_999_000,
            user_id: "00000000-0000-7000-8000-000000000010".into(),
            user_email: "dev@example.com".into(),
            user_name: "Dev".into(),
        };
        assert_eq!(format!("{pauta:?}"), "PautaSessionCredentials(***)");
        assert!(!format!("{pauta:?}").contains("pauta_jwt_super_secret"));
        assert!(!format!("{pauta:?}").contains("pauta_refresh_super_secret"));

        store.set_pauta_session(&pauta).expect("set pauta");
        assert_eq!(
            store
                .get_pauta_session()
                .expect("get pauta")
                .expect("some")
                .user_email,
            "dev@example.com"
        );
        store.delete_pauta_session().expect("del pauta");
        assert_eq!(store.get_pauta_session().expect("get pauta"), None);
        // Deepgram e Codex permanecem intocados!
        assert!(store.has_deepgram_api_key().expect("dg still present"));
        assert!(store.get_codex_credentials().expect("codex still present").is_some());
    }
}
