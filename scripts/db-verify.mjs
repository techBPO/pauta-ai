import { existsSync, readFileSync } from "node:fs";
import { createConnection } from "node:net";
import { resolve } from "node:path";

const DISPOSABLE_HOSTS = new Set(["127.0.0.1", "localhost", "::1", "postgres", "pauta-postgres"]);
// Parâmetros de query do libpq/Prisma que podem sobrescrever o destino da conexão.
const FORBIDDEN_QUERY_PARAMS = new Set(["host", "hostaddr", "port", "service"]);
const EXTRA_DATABASE_ENV_KEYS = [
  "SHADOW_DATABASE_URL",
  "DIRECT_URL",
  "DIRECT_DATABASE_URL",
  "PRISMA_DATABASE_URL",
];
const PRISMA_CONFIG_CANDIDATES = [
  ["packages", "database", "prisma", "schema.prisma"],
  ["packages", "database", "prisma.config.ts"],
  ["packages", "database", "prisma.config.mts"],
  ["packages", "database", "prisma.config.js"],
  ["packages", "database", "prisma.config.mjs"],
  ["packages", "database", "prisma.config.cjs"],
  ["prisma", "schema.prisma"],
  ["prisma.config.ts"],
  ["prisma.config.mts"],
  ["prisma.config.js"],
  ["prisma.config.mjs"],
  ["prisma.config.cjs"],
];

/**
 * Valida que uma URL de banco aponta para um PostgreSQL descartável (loopback ou serviço local).
 * Evita rodar migrations ou testes destrutivos contra bancos remotos/reais (AGENTS.md).
 */
export function parseDisposablePostgresTarget(rawUrl, envName = "DATABASE_URL") {
  let parsed;
  try {
    parsed = new URL(rawUrl);
  } catch {
    throw new Error(`${envName} inválida: informe uma URL PostgreSQL válida.`);
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `${envName} inválida: protocolo "${parsed.protocol}" não é PostgreSQL (use postgres:// ou postgresql://).`,
    );
  }

  const authorityMatch = /^[^:]+:\/\/([^/?#]*)/.exec(rawUrl);
  if (authorityMatch?.[1]?.includes(",")) {
    throw new Error(
      `${envName} inválida: autoridade multi-host não é permitida em ambiente de verificação descartável.`,
    );
  }

  for (const key of parsed.searchParams.keys()) {
    if (FORBIDDEN_QUERY_PARAMS.has(key.toLowerCase())) {
      throw new Error(
        `${envName} recusada: parâmetro de query "${key}" não é permitido porque pode redirecionar a conexão para fora do host descartável.`,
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

const ALLOWED_PRISMA_URL_RHS =
  /^(?:env\(\s*["']DATABASE_URL["']\s*\)|process\.env\.DATABASE_URL|process\.env\[\s*["']DATABASE_URL["']\s*\])$/;

export function collectExtraDatabaseUrls(env) {
  const result = {};
  if (!env || typeof env !== "object") return result;
  for (const [key, value] of Object.entries(env)) {
    if (key === "DATABASE_URL" || typeof value !== "string") continue;
    const trimmed = value.trim();
    if (!trimmed) continue;
    const looksLikeDbVar =
      EXTRA_DATABASE_ENV_KEYS.includes(key) ||
      /(?:DATABASE|POSTGRES|PG)_?URL$/i.test(key) ||
      /^postgres(?:ql)?:\/\//i.test(trimmed);
    if (looksLikeDbVar) {
      result[key] = trimmed;
    }
  }
  return result;
}

export function findForbiddenPrismaConnections(content) {
  if (typeof content !== "string" || !content) return [];
  // Remove comentários de bloco e linha preservando "://" dentro de literais de URL.
  const withoutComments = content
    .replace(/\/\*[\s\S]*?\*\//g, "")
    .replace(/(^|[^:])\/\/.*$/gm, "$1");
  const found = new Set();

  // 1. Conexões secundárias proibidas em qualquer forma (com ou sem aspas/colchetes).
  for (const match of withoutComments.matchAll(/\b(shadowDatabaseUrl|directUrl)\b/g)) {
    if (match[1]) found.add(match[1]);
  }

  // 2. Literais postgres:// ou postgresql:// hardcoded não são permitidos em schema/config.
  if (/\bpostgres(?:ql)?:\/\//i.test(withoutComments)) {
    found.add("literal:postgres-url");
  }

  // 3. Qualquer chave url (sem aspas, com aspas ou computada) precisa apontar só para DATABASE_URL.
  const urlKeyPattern = /(?:\[\s*["'`]url["'`]\s*\]|["'`]url["'`]|\burl\b)\s*[:=]\s*([^\n\r,}]+)/g;
  for (const match of withoutComments.matchAll(urlKeyPattern)) {
    const rhs = (match[1] ?? "").trim().replace(/;+$/, "").trim();
    if (!ALLOWED_PRISMA_URL_RHS.test(rhs)) {
      found.add("url:non-DATABASE_URL");
    }
  }

  // 4. Qualquer leitura de env(...) ou process.env no arquivo Prisma precisa ser DATABASE_URL.
  for (const match of withoutComments.matchAll(/\benv\(\s*["'`]([^"'`]+)["'`]\s*\)/g)) {
    if (match[1] && match[1] !== "DATABASE_URL") {
      found.add(`env:${match[1]}`);
    }
  }
  for (const match of withoutComments.matchAll(/\bprocess\.env\.([A-Za-z_][A-Za-z0-9_]*)\b/g)) {
    if (match[1] && match[1] !== "DATABASE_URL") {
      found.add(`env:${match[1]}`);
    }
  }
  for (const match of withoutComments.matchAll(/\bprocess\.env\[\s*["'`]([^"'`]+)["'`]\s*\]/g)) {
    if (match[1] && match[1] !== "DATABASE_URL") {
      found.add(`env:${match[1]}`);
    }
  }

  return [...found];
}

export function inspectPrismaFiles(rootDir) {
  const found = new Set();
  for (const parts of PRISMA_CONFIG_CANDIDATES) {
    const filePath = resolve(rootDir, ...parts);
    if (!existsSync(filePath)) continue;
    try {
      const content = readFileSync(filePath, "utf8");
      for (const key of findForbiddenPrismaConnections(content)) {
        found.add(key);
      }
    } catch {
      // Se o arquivo existir mas não puder ser lido, força falha conservadora no preflight.
      found.add(`unreadable:${parts.join("/")}`);
    }
  }
  return [...found];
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
  extraDatabaseUrls = {},
  forbiddenPrismaConnections = [],
  requireDbTests,
}) {
  const trimmedUrl = typeof databaseUrl === "string" ? databaseUrl.trim() : "";
  const hasAnyDbPackage = hasDatabasePackage || hasApiApp;

  // Bloqueia conexões alternativas no schema/config do Prisma (shadowDatabaseUrl / directUrl)
  // para garantir que Prisma Migrate utilize exclusivamente a DATABASE_URL validada.
  if (forbiddenPrismaConnections.length > 0) {
    return {
      mode: "fail",
      reason: `Configuração Prisma recusada: conexões alternativas (${forbiddenPrismaConnections.join(", ")}) não são permitidas no ambiente de verificação descartável; use apenas DATABASE_URL.`,
      target: null,
      steps: [],
    };
  }

  // Valida DATABASE_URL e todas as variáveis secundárias imediatamente sempre que estiverem
  // definidas — mesmo antes de existirem pacotes de banco — impedindo acesso a banco real.
  let target = null;
  if (trimmedUrl) {
    try {
      target = parseDisposablePostgresTarget(trimmedUrl, "DATABASE_URL");
    } catch (err) {
      return {
        mode: "fail",
        reason: err instanceof Error ? err.message : String(err),
        target: null,
        steps: [],
      };
    }
  }

  for (const [envName, rawValue] of Object.entries(extraDatabaseUrls)) {
    const trimmedExtra = typeof rawValue === "string" ? rawValue.trim() : "";
    if (!trimmedExtra) continue;
    try {
      parseDisposablePostgresTarget(trimmedExtra, envName);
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
