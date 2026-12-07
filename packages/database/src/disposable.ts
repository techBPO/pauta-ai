const DISPOSABLE_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "postgres", "pauta-postgres"]);
const FORBIDDEN_QUERY_PARAMS = new Set(["host", "hostaddr", "port", "service"]);

export interface DisposableDatabaseTarget {
  host: string;
  port: number;
  database: string;
}

/**
 * Valida que uma URL de banco aponta estritamente para um PostgreSQL descartável
 * (loopback ou serviço local de container), bloqueando overrides de query do libpq/Prisma
 * e autoridades multi-host. Protege scripts diretos (`db:migrate:test`, `test:integration`)
 * contra alteração ou truncamento acidental de banco real (AGENTS.md).
 */
export function assertDisposableDatabaseUrl(
  rawUrl: string | undefined,
  envName = "DATABASE_URL",
): DisposableDatabaseTarget {
  const trimmed = typeof rawUrl === "string" ? rawUrl.trim() : "";
  if (!trimmed) {
    throw new Error(`${envName} é obrigatória para executar operações em banco descartável.`);
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${envName} inválida: informe uma URL PostgreSQL válida.`);
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `${envName} inválida: protocolo "${parsed.protocol}" não é PostgreSQL (use postgres:// ou postgresql://).`,
    );
  }

  const authorityMatch = /^[^:]+:\/\/([^/?#]*)/.exec(trimmed);
  if (authorityMatch?.[1]?.includes(",")) {
    throw new Error(
      `${envName} inválida: autoridade multi-host não é permitida em banco descartável.`,
    );
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMS.has(key.toLowerCase())) {
      throw new Error(
        `${envName} recusada: parâmetro de query "${key}" não é permitido em banco descartável.`,
      );
    }
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!DISPOSABLE_HOSTS.has(host)) {
    throw new Error(
      `${envName} recusada: host "${host}" não é um ambiente descartável permitido (use 127.0.0.1, localhost, ::1 ou postgres).`,
    );
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`${envName} inválida: porta "${parsed.port}" fora do intervalo válido.`);
  }

  const database = parsed.pathname.replace(/^\/+/, "").trim();
  if (!database) {
    throw new Error(`${envName} inválida: nome do banco de dados ausente no caminho da URL.`);
  }

  return { host, port, database };
}
