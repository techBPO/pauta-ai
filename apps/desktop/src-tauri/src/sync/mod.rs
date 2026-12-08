//! Sincronização opt-in com a API do Pauta (Spec 005 — R4.1 e R4.2).
//!
//! - **INV-04 (opt-in estrito):** sem sessão conectada e workspace ativo, nenhuma
//!   requisição HTTP é disparada e todo o modo local continua funcionando offline.
//! - **Refresh single-flight:** renovação de token serializada por `Mutex<()>` para
//!   evitar duas chamadas simultâneas a `/v1/auth/refresh`.
//! - **Anti-ressurreição e revogação offline -> online (INV-07 / INV-11):** fila FIFO
//!   por `meeting_id`, descarte em `410 Gone`, registro de conflito em `409 Conflict`
//!   e purga imediata com `secure_delete` de cópias `remote_readonly` revogadas.

mod automation;
pub mod client;

pub use automation::{AutomationRequest, AutomationScope};

pub use client::{
    AuthResult, MAX_GAPS_PER_BATCH, MAX_SEGMENTS_BATCH_BYTES, MAX_SEGMENTS_PER_BATCH,
    PautaAccountStatus, SearchAccount, SearchHit, SearchSourceRef, SharingUpdateResult, SyncClient,
    SyncError, SyncReport, WorkspaceMemberDto, WorkspaceSummary,
    split_segments_and_gaps_into_batches, validate_api_base_url,
};
