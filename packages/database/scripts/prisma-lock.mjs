import { createHash } from "node:crypto";
import { createServer } from "node:net";

const TCP_PORT_BASE = 49_152;
const TCP_PORT_RANGE = 16_000;
// Passo primo (coprimo com 16_000) maior que blocos típicos de 100 portas excluídas do Windows/WinNAT.
const TCP_PORT_STRIDE = 1_009;
const DEFAULT_MAX_TCP_PORT_ATTEMPTS = 32;

/**
 * Resolve um endpoint de mutex 100% gerenciado pelo kernel do SO (sem arquivos em disco):
 * - Windows: Named Pipe (`\\.\pipe\...`)
 * - Linux: Abstract Unix Domain Socket (`\0...`)
 * - Outros POSIX (ex.: macOS): TCP loopback (`127.0.0.1`, `exclusive: true`) em porta efêmera determinística.
 * Em todos os casos, o kernel libera o mutex automaticamente se o processo encerrar ou cair.
 */
export function resolveKernelMutexEndpoint(key, platform = process.platform, tcpAttempt = 0) {
  const digest = createHash("sha256").update(key, "utf8").digest();
  const hashHex = digest.toString("hex").slice(0, 24);
  const name = `pauta-prisma-gen-${hashHex}`;
  if (platform === "win32") {
    return { kind: "ipc", path: `\\\\.\\pipe\\${name}` };
  }
  if (platform === "linux") {
    return { kind: "ipc", path: `\0${name}` };
  }
  const attempt = Number.isInteger(tcpAttempt) && tcpAttempt >= 0 ? tcpAttempt : 0;
  const baseOffset = digest.readUInt16BE(0) % TCP_PORT_RANGE;
  const port = TCP_PORT_BASE + ((baseOffset + attempt * TCP_PORT_STRIDE) % TCP_PORT_RANGE);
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
  const platform = options.platform ?? process.platform;
  const listen = options.listen ?? tryListen;
  const maxTcpPortAttempts = options.maxTcpPortAttempts ?? DEFAULT_MAX_TCP_PORT_ATTEMPTS;
  const deadline = Date.now() + timeoutMs;

  let server = null;
  let tcpAttempt = 0;
  while (server === null) {
    const endpoint = resolveKernelMutexEndpoint(key, platform, tcpAttempt);
    try {
      server = await listen(endpoint);
    } catch (err) {
      const code = err && typeof err === "object" && "code" in err ? err.code : undefined;
      if (code === "EADDRINUSE") {
        if (Date.now() > deadline) {
          throw new Error(`Timeout (${timeoutMs}ms) aguardando mutex do kernel (${key}).`);
        }
        await delay(retryMs);
        continue;
      }
      if (code === "EACCES" && endpoint.kind === "tcp") {
        tcpAttempt += 1;
        if (tcpAttempt >= maxTcpPortAttempts) {
          throw err;
        }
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
