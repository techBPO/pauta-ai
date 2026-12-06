const REDACTED = "[REDACTED]";

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(text|transcript|segment|segments|note|notes|token|secret|password|passwd|authorization|auth|apikey|api_key|cookie|credential|credentials)($|[_-])/i;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

export function sanitizeLogPayload(value: unknown): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (Array.isArray(value)) {
    return value.map((item) => sanitizeLogPayload(item));
  }

  if (typeof value === "object") {
    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : sanitizeLogPayload(val);
    }
    return out;
  }

  return value;
}

export type LogLevel = "info" | "warn" | "error";

export interface SafeLogger {
  info(event: string, payload?: Record<string, unknown>): void;
  warn(event: string, payload?: Record<string, unknown>): void;
  error(event: string, payload?: Record<string, unknown>): void;
}

export function createSafeLogger(
  sink: (line: string) => void = (line) => console.log(line),
): SafeLogger {
  function emit(level: LogLevel, event: string, payload?: Record<string, unknown>): void {
    const entry = {
      ts: new Date().toISOString(),
      level,
      event,
      ...(payload ? { data: sanitizeLogPayload(payload) } : {}),
    };
    sink(JSON.stringify(entry));
  }

  return {
    info: (event, payload) => emit("info", event, payload),
    warn: (event, payload) => emit("warn", event, payload),
    error: (event, payload) => emit("error", event, payload),
  };
}
