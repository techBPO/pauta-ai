import { createHash } from "node:crypto";
import { createServer } from "node:net";

/**
 * Resolve um endpoint de mutex 100% gerenciado pelo kernel do SO (sem arquivos em disco):
 * - Windows: Named Pipe (`\\.\pipe\...`)
 * - Linux: Abstract Unix Domain Socket (`\0...`)
 * - Outros POSIX (ex.: macOS): TCP loopback (`127.0.0.1`, `exclusive: true`) em porta efêmera determinística.
 * Em todos os casos, o kernel libera o mutex automaticamente se o processo encerrar ou cair.
 */
export function resolveKernelMutexEndpoint(key, platform = process.platform) {
  const digest = createHash("sha256").update(key, "utf8").digest();
  const hashHex = digest.toString("hex").slice(0, 24);
  const name = `pauta-prisma-gen-${hashHex}`;
  if (platform === "win32") {
    return { kind: "ipc", path: `\\\\.\\pipe\\${name}` };
  }
  if (platform === "linux") {
    return { kind: "ipc", path: `\0${name}` };
  }
  const port = 49_152 + (digest.readUInt16BE(0) % 16_000);
  return { kind: "tcp", host: "127.0.0.1", port };
}

function tryListen(endpoint) {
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
    if (endpoint.kind === "ipc") {
      server.listen(endpoint.path);
    } else {
      server.listen({ host: endpoint.host, port: endpoint.port, exclusive: true });
    }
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
      server = await tryListen(endpoint);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code === "EADDRINUSE") {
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
  }
}
