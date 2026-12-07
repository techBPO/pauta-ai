const REDACTED = "[REDACTED]";
const CIRCULAR = "[CIRCULAR]";

const STATIC_EVENT_PATTERN = /^[a-z][a-z0-9._-]{0,63}$/;

const SENSITIVE_KEY_PATTERN =
  /(^|[_-])(text|transcript|segment|segments|note|notes|summary|token|bearer|secret|password|passwd|authorization|auth|apikey|api_key|cookie|credential|credentials)($|[_-])/i;

function isSensitiveKey(key: string): boolean {
  const normalized = key.replace(/([a-z])([A-Z])/g, "$1_$2").toLowerCase();
  return SENSITIVE_KEY_PATTERN.test(normalized);
}

function sanitizeInternal(value: unknown, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined) {
    return value;
  }

  if (value instanceof Error) {
    const errorCode =
      "code" in value && typeof (value as { code?: unknown }).code === "string"
        ? (value as { code: string }).code
        : undefined;
    return errorCode ? { name: value.name, code: errorCode } : { name: value.name };
  }

  if (typeof value === "object") {
    if (seen.has(value)) {
      return CIRCULAR;
    }
    seen.add(value);

    if (Array.isArray(value)) {
      return value.map((item) => sanitizeInternal(item, seen));
    }

    const out: Record<string, unknown> = {};
    for (const [key, val] of Object.entries(value as Record<string, unknown>)) {
      out[key] = isSensitiveKey(key) ? REDACTED : sanitizeInternal(val, seen);
    }
    return out;
  }

  return value;
}

export function sanitizeLogPayload(value: unknown): unknown {
  return sanitizeInternal(value, new WeakSet<object>());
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
    if (!STATIC_EVENT_PATTERN.test(event)) {
      throw new Error(
        "INV-12: campo 'event' do log deve ser um identificador estático (ex.: 'capture.started')",
      );
    }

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
