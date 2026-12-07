import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import {
  collectExtraDatabaseUrls,
  inspectPrismaFiles,
  parseDisposablePostgresTarget,
} from "../../../scripts/db-verify.mjs";

// Guarda obrigatória mesmo quando `db:migrate:test` é invocado diretamente fora de `pnpm verify`.
const rootDir = resolve(process.cwd(), "..", "..");
const prismaIssues = inspectPrismaFiles(rootDir);
if (prismaIssues.length > 0) {
  console.error(
    `[db:migrate:test] Recusado: configuração Prisma proibida (${prismaIssues.join(", ")}).`,
  );
  process.exit(1);
}

const rawUrl = process.env.DATABASE_URL?.trim();
if (!rawUrl) {
  console.error("[db:migrate:test] Recusado: DATABASE_URL não definida.");
  process.exit(1);
}

try {
  parseDisposablePostgresTarget(rawUrl, "DATABASE_URL");
  for (const [envName, value] of Object.entries(collectExtraDatabaseUrls(process.env))) {
    parseDisposablePostgresTarget(value, envName);
  }
} catch (err) {
  console.error(`[db:migrate:test] ${err instanceof Error ? err.message : String(err)}`);
  process.exit(1);
}

const isWindows = process.platform === "win32";
const result = isWindows
  ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm", "exec", "prisma", "migrate", "deploy"], {
      stdio: "inherit",
      shell: false,
    })
  : spawnSync("pnpm", ["exec", "prisma", "migrate", "deploy"], {
      stdio: "inherit",
      shell: false,
    });

if (result.error) {
  console.error("[db:migrate:test] Falha ao iniciar prisma migrate deploy:", result.error.message);
  process.exit(1);
}

process.exit(result.status ?? 1);
