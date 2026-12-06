//! Logger estruturado seguro (R3.6, INV-12).
//!
//! Cada evento é uma linha JSON `{"ts_ms", "level", "event", "data"}`. A segurança
//! vem do formato, não de disciplina:
//! - o nome do evento é um identificador estático (`capture.gap_recorded`); qualquer
//!   outra coisa vira `log.invalid_event`;
//! - os valores só podem ser números, booleanos ou códigos estáticos (`LogValue`).
//!   Não existe variante para texto livre, então não há como passar uma transcrição,
//!   uma nota ou um título de reunião ao logger;
//! - código que não parece identificador e chave com nome sensível (`text`,
//!   `transcript`, `notes`, `token`, `password`, `api_key`...) viram `[REDACTED]`,
//!   espelhando `sanitizeLogPayload` de `@pauta/shared`.

use std::io::Write;
use std::sync::{Arc, Mutex};
use std::time::{SystemTime, UNIX_EPOCH};

use serde_json::{Map, Value, json};

const REDACTED: &str = "[REDACTED]";
const INVALID_EVENT: &str = "log.invalid_event";

/// Valor permitido num campo de log.
#[derive(Clone, Copy, Debug)]
pub enum LogValue {
    U64(u64),
    I64(i64),
    F64(f64),
    Bool(bool),
    /// Código estático (ex.: `"microphone"`, `"checksum_mismatch"`).
    Code(&'static str),
}

impl From<u64> for LogValue {
    fn from(v: u64) -> Self {
        LogValue::U64(v)
    }
}
impl From<usize> for LogValue {
    fn from(v: usize) -> Self {
        LogValue::U64(v as u64)
    }
}
impl From<u32> for LogValue {
    fn from(v: u32) -> Self {
        LogValue::U64(v as u64)
    }
}
impl From<i64> for LogValue {
    fn from(v: i64) -> Self {
        LogValue::I64(v)
    }
}
impl From<i32> for LogValue {
    fn from(v: i32) -> Self {
        LogValue::I64(v as i64)
    }
}
impl From<f64> for LogValue {
    fn from(v: f64) -> Self {
        LogValue::F64(v)
    }
}
impl From<f32> for LogValue {
    fn from(v: f32) -> Self {
        LogValue::F64(v as f64)
    }
}
impl From<bool> for LogValue {
    fn from(v: bool) -> Self {
        LogValue::Bool(v)
    }
}
impl From<&'static str> for LogValue {
    fn from(v: &'static str) -> Self {
        LogValue::Code(v)
    }
}

/// Destino das linhas de log.
pub trait LogSink: Send + Sync {
    fn write_line(&self, line: &str);
}

/// Escreve no stderr (o padrão do app).
pub struct StderrSink;

impl LogSink for StderrSink {
    fn write_line(&self, line: &str) {
        let _ = writeln!(std::io::stderr().lock(), "{line}");
    }
}

/// Guarda as linhas em memória (testes).
#[derive(Default)]
pub struct MemorySink(Mutex<Vec<String>>);

impl MemorySink {
    pub fn lines(&self) -> Vec<String> {
        self.0.lock().map(|l| l.clone()).unwrap_or_default()
    }
}

impl LogSink for MemorySink {
    fn write_line(&self, line: &str) {
        if let Ok(mut l) = self.0.lock() {
            l.push(line.to_string());
        }
    }
}

#[derive(Clone, Copy, Debug, PartialEq, Eq)]
pub enum Level {
    Info,
    Warn,
    Error,
}

impl Level {
    fn as_str(self) -> &'static str {
        match self {
            Level::Info => "info",
            Level::Warn => "warn",
            Level::Error => "error",
        }
    }
}

#[derive(Clone)]
pub struct Logger {
    sink: Arc<dyn LogSink>,
}

impl Logger {
    pub fn new(sink: Arc<dyn LogSink>) -> Self {
        Self { sink }
    }

    pub fn stderr() -> Self {
        Self::new(Arc::new(StderrSink))
    }

    /// Logger em memória e o acesso às linhas (testes).
    pub fn memory() -> (Logger, Arc<MemorySink>) {
        let sink = Arc::new(MemorySink::default());
        (Logger::new(sink.clone()), sink)
    }

    pub fn info(&self, event: &'static str, fields: &[(&'static str, LogValue)]) {
        self.emit(Level::Info, event, fields);
    }

    pub fn warn(&self, event: &'static str, fields: &[(&'static str, LogValue)]) {
        self.emit(Level::Warn, event, fields);
    }

    pub fn error(&self, event: &'static str, fields: &[(&'static str, LogValue)]) {
        self.emit(Level::Error, event, fields);
    }

    fn emit(&self, level: Level, event: &'static str, fields: &[(&'static str, LogValue)]) {
        let event = if is_identifier(event, 64) {
            event
        } else {
            INVALID_EVENT
        };
        let mut data = Map::new();
        for (key, value) in fields {
            let key = if is_identifier_key(key) {
                *key
            } else {
                "invalid_key"
            };
            let value = if is_sensitive_key(key) {
                json!(REDACTED)
            } else {
                to_json(*value)
            };
            data.insert(key.to_string(), value);
        }
        let ts_ms = SystemTime::now()
            .duration_since(UNIX_EPOCH)
            .map(|d| d.as_millis() as u64)
            .unwrap_or(0);
        let mut entry = json!({ "ts_ms": ts_ms, "level": level.as_str(), "event": event });
        if !data.is_empty() {
            entry["data"] = Value::Object(data);
        }
        self.sink.write_line(&entry.to_string());
    }
}

fn to_json(v: LogValue) -> Value {
    match v {
        LogValue::U64(n) => json!(n),
        LogValue::I64(n) => json!(n),
        LogValue::F64(n) if n.is_finite() => json!(n),
        LogValue::F64(_) => Value::Null,
        LogValue::Bool(b) => json!(b),
        LogValue::Code(c) if is_identifier(c, 64) => json!(c),
        LogValue::Code(_) => json!(REDACTED),
    }
}

/// `^[a-z][a-z0-9._-]{0,max-1}$`, o mesmo formato de evento de `@pauta/shared`.
fn is_identifier(s: &str, max: usize) -> bool {
    let mut chars = s.chars();
    matches!(chars.next(), Some(c) if c.is_ascii_lowercase())
        && s.len() <= max
        && chars
            .all(|c| c.is_ascii_lowercase() || c.is_ascii_digit() || matches!(c, '.' | '_' | '-'))
}

fn is_identifier_key(s: &str) -> bool {
    !s.is_empty() && s.len() <= 64 && s.chars().all(|c| c.is_ascii_alphanumeric() || c == '_')
}

const SENSITIVE_WORDS: &[&str] = &[
    "text",
    "transcript",
    "segment",
    "segments",
    "note",
    "notes",
    "token",
    "bearer",
    "secret",
    "password",
    "passwd",
    "authorization",
    "auth",
    "apikey",
    "cookie",
    "credential",
    "credentials",
    "title",
];

/// Chave cujo valor nunca pode ir para o log. `camelCase` é normalizado para
/// `snake_case` e cada parte é comparada com a lista (`api_key` também conta).
pub fn is_sensitive_key(key: &str) -> bool {
    let mut snake = String::with_capacity(key.len() + 4);
    let mut prev_lower = false;
    for c in key.chars() {
        if c.is_ascii_uppercase() && prev_lower {
            snake.push('_');
        }
        prev_lower = c.is_ascii_lowercase() || c.is_ascii_digit();
        snake.push(c.to_ascii_lowercase());
    }
    let parts: Vec<&str> = snake.split(['_', '-']).filter(|p| !p.is_empty()).collect();
    parts.iter().any(|p| SENSITIVE_WORDS.contains(p))
        || parts.windows(2).any(|w| w[0] == "api" && w[1] == "key")
}
