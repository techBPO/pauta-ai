import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";

const DISPOSABLE_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "postgres", "pauta-postgres"]);
// Parâmetros de query do libpq/Prisma que podem sobrescrever o destino da conexão.
const FORBIDDEN_QUERY_PARAMS = new Set(["host", "hostaddr", "port", "service"]);

/**
 * Valida que DATABASE_URL aponta para um PostgreSQL descartável (loopback ou serviço local).
 * Evita rodar migrations ou testes destrutivos contra bancos remotos/reais (AGENTS.md).
 */
export function parseDisposablePostgresTarget(rawUrl) {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error("DATABASE_URL inválida: informe uma URL PostgreSQL válida.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `DATABASE_URL inválida: protocolo "${parsed.protocol}" não é PostgreSQL (use postgres:// ou postgresql://).`,
    );
  }

  const authorityMatch = /^[^:]+:\/\/([^/?#]*)/.exec(rawUrl);
  if (authorityMatch?.[1]?.includes(",")) {
    throw new Error(
      "DATABASE_URL inválida: autoridade multi-host não é permitida em ambiente de verificação descartável.",
    );
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMS.has(key.toLowerCase())) {
      throw new Error(
        `DATABASE_URL recusada: parâmetro de query "${key}" não é permitido porque pode redirecionar a conexão para fora do host descartável.`,
      );
    }
  }

  const host = parsed.hostname.replace(/^\[|\]$/g, "").toLowerCase();
  if (!DISPOSABLE_HOSTS.has(host)) {
    throw new Error(
      `DATABASE_URL recusada: host "${host}" não é um ambiente descartável permitido (use 127.0.0.1, localhost, ::1 ou postgres).`,
    );
  }

  const port = parsed.port ? Number.parseInt(parsed.port, 10) : 5432;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`DATABASE_URL inválida: porta "${parsed.port}" fora do intervalo válido.`);
  }

  const database = parsed.pathname.replace(/^\/+/, "").trim();
  if (!database) {
    throw new Error("DATABASE_URL inválida: nome do banco de dados ausente no caminho da URL.");
  }

  return { host, port, database };
}

export function readPackageScripts(packageJsonPath) {
  if (!existsSync(packageJsonPath)) return {};
  try {
    const raw = JSON.parse(readFileSync(packageJsonPath, "utf8"));
    return typeof raw?.scripts === "object" && raw.scripts !== null ? raw.scripts : {};
  } catch {
    return {};
  }
}

export function planDatabaseVerifySteps({
  hasDatabasePackage,
  hasApiApp,
  hasDatabaseMigrateScript,
  hasDatabaseIntegrationScript,
  hasApiIntegrationScript,
  databaseUrl,
  requireDbTests,
}) {
  const trimmedUrl = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  const hasAnyDbPackage = hasDatabasePackage || hasApiApp;

  // Valida DATABASE_URL imediatamente sempre que estiver definida — mesmo antes de
  // existirem pacotes de banco — para que nenhum teste rode apontando para banco real.
  let target = null;
  if (trimmedUrl) {
    try {
      target = parseDisposablePostgresTarget(trimmedUrl);
    } catch (err) {
      return {
        mode: "fail",
        reason: err instanceof Error ? err.message : String(err),
        target: null,
        steps: [],
      };
    }
  }

  if (!hasAnyDbPackage && !requireDbTests) {
    return {
      mode: "none",
      reason:
        "Nenhum pacote com testes de integração PostgreSQL encontrado ainda (entra na Fatia 1).",
      target,
      steps: [],
    };
  }

  if (!trimmedUrl) {
    if (requireDbTests) {
      return {
        mode: "fail",
        reason:
          "PAUTA_REQUIRE_DB_TESTS=1 exige DATABASE_URL apontando para um PostgreSQL descartável (ex.: docker compose -f infra/docker-compose.yml up -d).",
        target: null,
        steps: [],
      };
    }

    return {
      mode: "skip",
      reason:
        "DATABASE_URL ausente; pulando testes de integração PostgreSQL (defina DATABASE_URL ou suba infra/docker-compose.yml para executá-los).",
      target: null,
      steps: [],
    };
  }

  if (requireDbTests) {
    if (hasDatabasePackage && !hasDatabaseMigrateScript) {
      return {
        mode: "fail",
        reason:
          "PAUTA_REQUIRE_DB_TESTS=1 exige o script db:migrate:test em packages/database/package.json.",
        target: null,
        steps: [],
      };
    }
    if (hasDatabasePackage && !hasDatabaseIntegrationScript) {
      return {
        mode: "fail",
        reason:
          "PAUTA_REQUIRE_DB_TESTS=1 exige o script test:integration em packages/database/package.json.",
        target: null,
        steps: [],
      };
    }
    if (hasApiApp && !hasApiIntegrationScript) {
      return {
        mode: "fail",
        reason:
          "PAUTA_REQUIRE_DB_TESTS=1 exige o script test:integration em apps/api/package.json.",
        target: null,
        steps: [],
      };
    }
  }

  const steps = [];
  if (hasDatabasePackage && hasDatabaseMigrateScript) {
    steps.push({
      label: "Migrations descartáveis (@pauta/database)",
      args: ["--filter", "@pauta/database", "run", "db:migrate:test"],
    });
  }
  if (hasDatabasePackage && hasDatabaseIntegrationScript) {
    steps.push({
      label: "Integração PostgreSQL (@pauta/database)",
      args: ["--filter", "@pauta/database", "run", "test:integration"],
    });
  }
  if (hasApiApp && hasApiIntegrationScript) {
    steps.push({
      label: "Integração PostgreSQL (@pauta/api)",
      args: ["--filter", "@pauta/api", "run", "test:integration"],
    });
  }

  if (steps.length === 0) {
    return {
      mode: "probe_only",
      reason:
        "PostgreSQL descartável verificado no ambiente; pacotes de integração (@pauta/database e @pauta/api) entram nas Fatias 1–3.",
      target,
      steps: [],
    };
  }

  return {
    mode: "run",
    reason: `Executando ${steps.length} etapa(s) contra PostgreSQL descartável em ${target.host}:${target.port}/${target.database}.`,
    target,
    steps,
  };
}

export function checkTcpReachable({ host, port, timeoutMs = 5000 }) {
  return new Promise((resolvePromise, rejectPromise) => {
    const socket = createConnection({ host, port });
    let settled = false;

    const finish = (err) => {
      if (settled) return;
      settled = true;
      socket.destroy();
      if (err) {
        rejectPromise(err);
      } else {
        resolvePromise();
      }
    };

    socket.setTimeout(timeoutMs);
    socket.once("connect", () => finish(null));
    socket.once("timeout", () =>
      finish(
        new Error(
          `Timeout (${timeoutMs}ms) ao conectar ao PostgreSQL descartável em ${host}:${port}.`,
        ),
      ),
    );
    socket.once("error", (err) =>
      finish(
        new Error(
          `Não foi possível conectar ao PostgreSQL descartável em ${host}:${port}: ${err.message}`,
        ),
      ),
    );
  });
}
