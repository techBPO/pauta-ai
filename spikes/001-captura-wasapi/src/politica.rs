//! Troca da saída padrão do Windows pela interface COM `IPolicyConfig`.
//!
//! A interface não é documentada pela Microsoft, mas é a mesma usada pelo painel
//! de som e por ferramentas conhecidas (EarTrumpet, SoundSwitch, AudioDeviceCmdlets).
//! Serve só para o teste de troca de dispositivo do spike; o produto não deve
//! depender dela.

#![allow(non_snake_case, clippy::upper_case_acronyms)]

use std::ffi::c_void;

use windows::Win32::System::Com::{CLSCTX_ALL, CoCreateInstance};
use windows::core::{GUID, HRESULT, HSTRING, IUnknown, IUnknown_Vtbl, PCWSTR, interface};

/// A ordem dos métodos importa: é a ordem da vtable.
#[interface("f8679f50-850a-41cf-9c72-430f290290c8")]
unsafe trait IPolicyConfig: IUnknown {
    fn GetMixFormat(&self, id: PCWSTR, fmt: *mut *mut c_void) -> HRESULT;
    fn GetDeviceFormat(&self, id: PCWSTR, padrao: i32, fmt: *mut *mut c_void) -> HRESULT;
    fn ResetDeviceFormat(&self, id: PCWSTR) -> HRESULT;
    fn SetDeviceFormat(&self, id: PCWSTR, a: *mut c_void, b: *mut c_void) -> HRESULT;
    fn GetProcessingPeriod(&self, id: PCWSTR, padrao: i32, a: *mut i64, b: *mut i64) -> HRESULT;
    fn SetProcessingPeriod(&self, id: PCWSTR, a: *mut i64) -> HRESULT;
    fn GetShareMode(&self, id: PCWSTR, modo: *mut c_void) -> HRESULT;
    fn SetShareMode(&self, id: PCWSTR, modo: *mut c_void) -> HRESULT;
    fn GetPropertyValue(&self, id: PCWSTR, chave: *const c_void, valor: *mut c_void) -> HRESULT;
    fn SetPropertyValue(&self, id: PCWSTR, chave: *const c_void, valor: *mut c_void) -> HRESULT;
    fn SetDefaultEndpoint(&self, id: PCWSTR, papel: u32) -> HRESULT;
    fn SetEndpointVisibility(&self, id: PCWSTR, visivel: i32) -> HRESULT;
}

const CLSID_POLICY_CONFIG_CLIENT: GUID = GUID::from_u128(0x870af99c_171d_4f9e_af0d_e63df40c2bc9);

/// Torna `id_dispositivo` o padrão para os três papéis (console, multimídia, comunicações).
/// COM precisa estar inicializado na thread.
pub fn definir_padrao(id_dispositivo: &str) -> windows::core::Result<()> {
    let id = HSTRING::from(id_dispositivo);
    unsafe {
        let pc: IPolicyConfig = CoCreateInstance(&CLSID_POLICY_CONFIG_CLIENT, None, CLSCTX_ALL)?;
        for papel in 0..3u32 {
            pc.SetDefaultEndpoint(PCWSTR(id.as_ptr()), papel).ok()?;
        }
    }
    Ok(())
}
