import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { planCargoTestRuns } from "./cargo-targets.mjs";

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

runPnpm("Biome (lint e formatação)", ["exec", "biome", "check", "."]);
runPnpm("Typecheck (Turborepo)", ["exec", "turbo", "run", "typecheck"]);
runPnpm("Vitest (raiz)", ["exec", "vitest", "run"]);
runPnpm("Testes TS (Turborepo)", ["exec", "turbo", "run", "test"]);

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
