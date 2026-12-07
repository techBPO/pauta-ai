import { createHash } from "node:crypto";
import { unlinkSync } from "node:fs";
import { createConnection, createServer } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";

/**
 * Resolve um endpoint de mutex gerenciado pelo kernel do SO:
 * - Windows: Named Pipe (`\\.\pipe\...`), destruído automaticamente pelo kernel ao encerrar o processo.
 * - Linux: Abstract Unix Domain Socket (`\0...`), sem arquivo em disco e liberado pelo kernel ao encerrar.
 * - Outros POSIX (ex.: macOS): socket Unix em tmpdir com sonda de conexão.
 */
export function resolveKernelMutexEndpoint(key, platform = process.platform) {
  const hash = createHash("sha256").update(key, "utf8").digest("hex").slice(0, 24);
  const name = `pauta-prisma-gen-${hash}`;
  if (platform === "win32") {
    return { path: `\\\\.\\pipe\\${name}`, isFileSocket: false };
  }
  if (platform === "linux") {
    return { path: `\0${name}`, isFileSocket: false };
  }
  return { path: join(tmpdir(), `${name}.sock`), isFileSocket: true };
}

function tryListen(endpointPath) {
  return new Promise((resolve, reject) => {
    const server = createServer();
    const onError = (err) => {
      server.removeListener("listening", onListening);
      reject(err);
    };
    const onListening = () => {
      server.removeListener("error", onError);
      resolve(server);
    };
    server.once("error", onError);
    server.once("listening", onListening);
    server.listen(endpointPath);
  });
}

function isFileSocketAlive(socketPath) {
  return new Promise((resolve) => {
    const conn = createConnection(socketPath);
    let settled = false;
    const finish = (alive) => {
      if (settled) return;
      settled = true;
      conn.destroy();
      resolve(alive);
    };
    conn.setTimeout(500);
    conn.once("connect", () => finish(true));
    conn.once("timeout", () => finish(true));
    conn.once("error", () => finish(false));
  });
}

function delay(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function withKernelMutex(
  key,
  fn,
  options = { timeoutMs: 120_000, retryMs: 25, platform: process.platform },
) {
  const timeoutMs = options.timeoutMs ?? 120_000;
  const retryMs = options.retryMs ?? 25;
  const endpoint = resolveKernelMutexEndpoint(key, options.platform ?? process.platform);
  const deadline = Date.now() + timeoutMs;

  let server = null;
  while (server === null) {
    try {
      server = await tryListen(endpoint.path);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code === "EADDRINUSE") {
        if (endpoint.isFileSocket && !(await isFileSocketAlive(endpoint.path))) {
          try {
            unlinkSync(endpoint.path);
          } catch {
            // Outro processo já removeu ou recriou o socket.
          }
          continue;
        }
        if (Date.now() > deadline) {
          throw new Error(`Timeout (${timeoutMs}ms) aguardando mutex do kernel (${key}).`);
        }
        await delay(retryMs);
        continue;
      }
      throw err;
    }
  }

  try {
    return await fn();
  } finally {
    await new Promise((resolve) => server.close(() => resolve()));
    if (endpoint.isFileSocket) {
      try {
        unlinkSync(endpoint.path);
      } catch {
        // ignore
      }
    }
  }
}
