import { spawnSync } from "node:child_process";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from "node:fs";
import { resolve } from "node:path";

const pkgDir = process.cwd();
const distDir = resolve(pkgDir, "dist");
const schemaPath = resolve(pkgDir, "prisma", "schema.prisma");
const generatedClientPath = resolve(distDir, "generated", "prisma", "client.ts");
const sentinelPath = resolve(distDir, ".prisma-generated.ok");
const lockPath = resolve(distDir, ".prisma-generate.lock");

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

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

mkdirSync(distDir, { recursive: true });

let lockFd = null;
const deadline = Date.now() + 30_000;

while (lockFd === null) {
  try {
    lockFd = openSync(lockPath, "wx");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
      try {
        if (Date.now() - statSync(lockPath).mtimeMs > 30_000) {
          unlinkSync(lockPath);
          continue;
        }
      } catch {
        // Lock já liberado por outro processo.
      }
      if (Date.now() > deadline) {
        console.error("[database] Timeout aguardando lock de prisma generate.");
        process.exit(1);
      }
      sleepSync(50);
      continue;
    }
    throw err;
  }
}

try {
  if (!isClientFresh()) {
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
      process.exit(1);
    }
    if (result.status !== 0) {
      process.exit(result.status ?? 1);
    }
    writeFileSync(sentinelPath, `${Date.now()}\n`, "utf8");
  }
} finally {
  try {
    closeSync(lockFd);
  } catch {
    // ignore
  }
  try {
    unlinkSync(lockPath);
  } catch {
    // ignore
  }
}
