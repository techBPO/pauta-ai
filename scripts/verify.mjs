import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { resolve } from "node:path";

const rootDir = process.cwd();
const isWindows = process.platform === "win32";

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

runPnpm("Biome (lint e formatação)", ["exec", "biome", "check", "."]);
runPnpm("Typecheck (Turborepo)", ["exec", "turbo", "run", "typecheck"]);
runPnpm("Testes TS (Turborepo)", ["exec", "turbo", "run", "test"]);

const rootCargoToml = resolve(rootDir, "Cargo.toml");
const tauriCargoToml = resolve(rootDir, "apps", "desktop", "src-tauri", "Cargo.toml");
const cargoCmd = isWindows ? "cargo.exe" : "cargo";

if (existsSync(rootCargoToml)) {
  runStep("Cargo test (workspace)", cargoCmd, ["test", "--workspace"]);
} else if (existsSync(tauriCargoToml)) {
  runStep("Cargo test (desktop)", cargoCmd, ["test", "--manifest-path", tauriCargoToml]);
} else {
  console.log(
    "\n==> [verify] Cargo test: nenhum crate de produto encontrado ainda (entra na Fatia 2).",
  );
}

console.log("\n[verify] Todas as verificações passaram.");
