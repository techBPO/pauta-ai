import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import {
  closeSync,
  existsSync,
  mkdirSync,
  openSync,
  readFileSync,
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
const recoverLockPath = resolve(distDir, ".prisma-generate-recover.lock");
const lockToken = randomUUID();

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

function isProcessAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    // EPERM significa processo vivo sem permissão de sinal; ESRCH significa processo encerrado.
    return Boolean(err && typeof err === "object" && "code" in err && err.code === "EPERM");
  }
}

function readLockMetadata(targetPath = lockPath) {
  try {
    const parsed = JSON.parse(readFileSync(targetPath, "utf8"));
    if (
      typeof parsed === "object" &&
      parsed !== null &&
      typeof parsed.pid === "number" &&
      typeof parsed.token === "string"
    ) {
      return parsed;
    }
  } catch {
    // Lock pode estar sendo escrito ou já ter sido removido.
  }
  return null;
}

function sleepSync(ms) {
  Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, ms);
}

/**
 * Remove um lock órfão e adquire o novo lock sob um lock exclusivo de recuperação,
 * revalidando o token observado para eliminar a corrida ABA entre dois processos.
 */
function tryRecoverAndAcquireStaleLock(observedStaleMeta) {
  let recoverFd = null;
  try {
    recoverFd = openSync(recoverLockPath, "wx");
  } catch {
    return null;
  }

  try {
    const current = readLockMetadata(lockPath);
    if (!current || current.token !== observedStaleMeta.token || isProcessAlive(current.pid)) {
      return null;
    }
    try {
      unlinkSync(lockPath);
    } catch {
      return null;
    }
    try {
      const fd = openSync(lockPath, "wx");
      writeFileSync(fd, JSON.stringify({ pid: process.pid, token: lockToken }), "utf8");
      return fd;
    } catch {
      return null;
    }
  } finally {
    try {
      closeSync(recoverFd);
    } catch {
      // ignore
    }
    try {
      unlinkSync(recoverLockPath);
    } catch {
      // ignore
    }
  }
}

mkdirSync(distDir, { recursive: true });

let lockFd = null;
const deadline = Date.now() + 120_000;

while (lockFd === null) {
  try {
    lockFd = openSync(lockPath, "wx");
    writeFileSync(lockFd, JSON.stringify({ pid: process.pid, token: lockToken }), "utf8");
  } catch (err) {
    if (err && typeof err === "object" && "code" in err && err.code === "EEXIST") {
      const meta = readLockMetadata(lockPath);
      if (meta && !isProcessAlive(meta.pid)) {
        const recoveredFd = tryRecoverAndAcquireStaleLock(meta);
        if (recoveredFd !== null) {
          lockFd = recoveredFd;
          break;
        }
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

let exitCode = 0;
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
      exitCode = 1;
    } else if (result.status !== 0) {
      exitCode = result.status ?? 1;
    } else {
      writeFileSync(sentinelPath, `${Date.now()}\n`, "utf8");
    }
  }
} finally {
  try {
    closeSync(lockFd);
  } catch {
    // ignore
  }
  // Remove o arquivo de lock somente se ainda pertencermos a ele (mesmo token).
  const currentMeta = readLockMetadata(lockPath);
  if (currentMeta?.token === lockToken) {
    try {
      unlinkSync(lockPath);
    } catch {
      // ignore
    }
  }
}

if (exitCode !== 0) {
  process.exit(exitCode);
}
