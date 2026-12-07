import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { planCargoTestRuns } from "./cargo-targets.mjs";
import {
  checkTcpReachable,
  collectExtraDatabaseUrls,
  inspectPrismaFiles,
  planDatabaseVerifySteps,
  readPackageScripts,
} from "./db-verify.mjs";

const rootDir = process.cwd();
const isWindows = process.platform === "win32";
const cargoCmd = isWindows ? "cargo.exe" : "cargo";

function runStep(label, command, args) {
  console.log(`\n==> [verify] ${label}`);
  const result = spawnSync(command, args, {
    cwd: rootDir,
    stdio: "inherit",
    shell: false,
  });

  if (result.error) {
    console.error(`[verify] Falha ao iniciar "${command}":`, result.error.message);
    process.exit(1);
  }

  if (result.status !== 0) {
    console.error(`[verify] Etapa "${label}" falhou (exit code ${result.status}).`);
    process.exit(result.status ?? 1);
  }
}

function runPnpm(label, args) {
  if (isWindows) {
    runStep(label, "cmd.exe", ["/d", "/s", "/c", "pnpm", ...args]);
    return;
  }
  runStep(label, "pnpm", args);
}

function readRootWorkspaceMembers() {
  const result = spawnSync(cargoCmd, ["metadata", "--no-deps", "--format-version", "1"], {
    cwd: rootDir,
    encoding: "utf8",
    shell: false,
  });

  if (result.error || result.status !== 0) {
    console.error("[verify] Falha ao ler cargo metadata do workspace raiz.");
    process.exit(result.status ?? 1);
  }

  const metadata = JSON.parse(result.stdout);
  const memberIds = new Set(metadata.workspace_members ?? []);
  return (metadata.packages ?? [])
    .filter((pkg) => memberIds.has(pkg.id))
    .map((pkg) => pkg.manifest_path);
}

// Preflight obrigatório ANTES de qualquer teste: rejeita DATABASE_URL inválida ou
// apontando para banco não descartável (AGENTS.md) e impede skip silencioso no CI.
const databasePkgPath = resolve(rootDir, "packages", "database", "package.json");
const apiPkgPath = resolve(rootDir, "apps", "api", "package.json");
const databaseScripts = readPackageScripts(databasePkgPath);
const apiScripts = readPackageScripts(apiPkgPath);
const requireDbTests =
  process.env.PAUTA_REQUIRE_DB_TESTS === "1" || process.env.PAUTA_REQUIRE_DB_TESTS === "true";

const dbPlan = planDatabaseVerifySteps({
  hasDatabasePackage: existsSync(databasePkgPath),
  hasApiApp: existsSync(apiPkgPath),
  hasDatabaseMigrateScript: typeof databaseScripts["db:migrate:test"] === "string",
  hasDatabaseIntegrationScript: typeof databaseScripts["test:integration"] === "string",
  hasApiIntegrationScript: typeof apiScripts["test:integration"] === "string",
  databaseUrl: process.env.DATABASE_URL,
  extraDatabaseUrls: collectExtraDatabaseUrls(process.env),
  forbiddenPrismaConnections: inspectPrismaFiles(rootDir),
  requireDbTests,
});

if (dbPlan.mode === "fail") {
  console.error(`\n[verify] Preflight PostgreSQL falhou: ${dbPlan.reason}`);
  process.exit(1);
}

runPnpm("Biome (lint e formatação)", ["exec", "biome", "check", "."]);
runPnpm("Typecheck (Turborepo)", ["exec", "turbo", "run", "typecheck"]);
runPnpm("Vitest (raiz)", ["exec", "vitest", "run"]);
runPnpm("Testes TS (Turborepo)", ["exec", "turbo", "run", "test"]);

if (dbPlan.mode === "none" || dbPlan.mode === "skip") {
  console.log(`\n==> [verify] PostgreSQL: ${dbPlan.reason}`);
} else {
  const { host, port, database } = dbPlan.target;
  console.log(`\n==> [verify] Verificando PostgreSQL descartável em ${host}:${port}/${database}`);
  try {
    await checkTcpReachable({ host, port, timeoutMs: 5000 });
  } catch (err) {
    console.error(`[verify] ${err instanceof Error ? err.message : String(err)}`);
    process.exit(1);
  }

  if (dbPlan.mode === "probe_only") {
    console.log(`==> [verify] ${dbPlan.reason}`);
  } else {
    for (const step of dbPlan.steps) {
      runPnpm(step.label, step.args);
    }
  }
}

const hasRootCargo = existsSync(resolve(rootDir, "Cargo.toml"));
const tauriManifestPath = resolve(rootDir, "apps", "desktop", "src-tauri", "Cargo.toml");
const hasTauriCargo = existsSync(tauriManifestPath);
const rootWorkspaceMembers = hasRootCargo ? readRootWorkspaceMembers() : [];

const cargoRuns = planCargoTestRuns({
  hasRootCargo,
  hasTauriCargo,
  tauriManifestPath,
  rootWorkspaceMembers,
});

if (cargoRuns.length === 0) {
  console.log(
    "\n==> [verify] Cargo test: nenhum crate de produto encontrado ainda (entra na Fatia 2).",
  );
} else {
  for (const run of cargoRuns) {
    runStep(run.label, cargoCmd, run.args);
  }
}

console.log("\n[verify] Todas as verificações passaram.");
