import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import { resolve } from "node:path";
import { withKernelMutex } from "./prisma-lock.mjs";

const pkgDir = process.cwd();
const distDir = resolve(pkgDir, "dist");
const schemaPath = resolve(pkgDir, "prisma", "schema.prisma");
const generatedClientPath = resolve(distDir, "generated", "prisma", "client.ts");
const sentinelPath = resolve(distDir, ".prisma-generated.ok");

function isClientFresh() {
  if (!existsSync(sentinelPath) || !existsSync(generatedClientPath) || !existsSync(schemaPath)) {
    return false;
  }
  try {
    return statSync(sentinelPath).mtimeMs >= statSync(schemaPath).mtimeMs;
  } catch {
    return false;
  }
}

mkdirSync(distDir, { recursive: true });

const exitCode = await withKernelMutex(pkgDir, async () => {
  if (isClientFresh()) {
    return 0;
  }

  try {
    unlinkSync(sentinelPath);
  } catch {
    // ignore
  }

  const isWindows = process.platform === "win32";
  const result = isWindows
    ? spawnSync("cmd.exe", ["/d", "/s", "/c", "pnpm", "exec", "prisma", "generate"], {
        cwd: pkgDir,
        stdio: "inherit",
        shell: false,
      })
    : spawnSync("pnpm", ["exec", "prisma", "generate"], {
        cwd: pkgDir,
        stdio: "inherit",
        shell: false,
      });

  if (result.error) {
    console.error("[database] Falha ao iniciar prisma generate:", result.error.message);
    return 1;
  }
  if (result.status !== 0) {
    return result.status ?? 1;
  }

  writeFileSync(sentinelPath, `${Date.now()}\n`, "utf8");
  return 0;
});

if (exitCode !== 0) {
  process.exit(exitCode);
}
