import { spawnSync } from "node:child_process";
import { randomUUID } from "node:crypto";
import { resolve } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { resolveKernelMutexEndpoint, withKernelMutex } from "../scripts/prisma-lock.mjs";
import { assertDisposableDatabaseUrl, createDatabaseClient, normalizeEmail } from "./index.ts";

describe("@pauta/database (unit)", () => {
  it("normaliza e-mail removendo espaços e convertendo para minúsculas", () => {
    expect(normalizeEmail("  Dev.User@Example.COM \n")).toBe("dev.user@example.com");
  });

  it("rejeita criação do cliente com DATABASE_URL vazia ou protocolo não-PostgreSQL", () => {
    expect(() => createDatabaseClient("")).toThrow(/DATABASE_URL/);
    expect(() => createDatabaseClient("   ")).toThrow(/DATABASE_URL/);
    expect(() => createDatabaseClient("mysql://user:pass@127.0.0.1:3306/pauta")).toThrow(
      /PostgreSQL/i,
    );
  });

  it("cria e encerra cliente com pool configurado para URL PostgreSQL válida sem abrir conexão imediata", async () => {
    const db = createDatabaseClient("postgresql://pauta:dev@127.0.0.1:5432/pauta_test");
    expect(db.prisma).toBeDefined();
    expect(db.pool).toBeDefined();
    await db.disconnect();
  });

  it("propriedade (fast-check): assertDisposableDatabaseUrl rejeita qualquer host remoto ou override de query", () => {
    const remoteHostArb = fc
      .tuple(
        fc.stringMatching(/^[a-z][a-z0-9-]{1,12}$/),
        fc.constantFrom("example.com", "prod.internal", "rds.amazonaws.com"),
      )
      .map(([sub, domain]) => `${sub}.${domain}`);

    fc.assert(
      fc.property(remoteHostArb, fc.integer({ min: 1024, max: 65535 }), (host, port) => {
        expect(() =>
          assertDisposableDatabaseUrl(`postgresql://u:p@${host}:${port}/pauta`),
        ).toThrow();
        expect(() =>
          assertDisposableDatabaseUrl(`postgresql://u:p@127.0.0.1:5432/pauta?host=${host}`),
        ).toThrow();
      }),
      { numRuns: 50 },
    );
  });

  it("script db:migrate:test recusa imediatamente DATABASE_URL não descartável mesmo chamado diretamente", () => {
    const scriptPath = resolve(import.meta.dirname, "..", "scripts", "migrate-test.mjs");
    const result = spawnSync(process.execPath, [scriptPath], {
      cwd: resolve(import.meta.dirname, ".."),
      env: {
        ...process.env,
        DATABASE_URL: "postgresql://pauta:secret@db.prod.example.com:5432/pauta",
      },
      encoding: "utf8",
      shell: false,
    });
    expect(result.status).toBe(1);
    expect(result.stderr).toMatch(/descartável/i);
  });

  it("propriedade (fast-check): withKernelMutex garante exclusão mútua estrita e liberação mesmo em erro (IPC nativo e TCP loopback)", async () => {
    expect(resolveKernelMutexEndpoint("k", "win32")).toEqual({
      kind: "ipc",
      path: expect.stringMatching(/^\\\\\.\\pipe\\pauta-prisma-gen-[a-f0-9]{24}$/),
    });
    expect(resolveKernelMutexEndpoint("k", "linux")).toEqual({
      kind: "ipc",
      path: expect.stringMatching(/^\0pauta-prisma-gen-[a-f0-9]{24}$/),
    });
    const darwinEndpoint = resolveKernelMutexEndpoint("k", "darwin");
    expect(darwinEndpoint.kind).toBe("tcp");
    if (darwinEndpoint.kind === "tcp") {
      expect(darwinEndpoint.host).toBe("127.0.0.1");
      expect(darwinEndpoint.port).toBeGreaterThanOrEqual(49_152);
      expect(darwinEndpoint.port).toBeLessThan(65_152);
    }

    await fc.assert(
      fc.asyncProperty(
        fc.constantFrom<NodeJS.Platform>(process.platform, "darwin"),
        fc.array(
          fc.record({
            delayMs: fc.integer({ min: 1, max: 10 }),
            shouldFail: fc.boolean(),
          }),
          { minLength: 2, maxLength: 6 },
        ),
        async (platform, tasks) => {
          const key = `test-mutex-${randomUUID()}`;
          let inFlight = 0;
          let maxInFlight = 0;
          let completed = 0;

          const results = await Promise.allSettled(
            tasks.map((task) =>
              withKernelMutex(
                key,
                async () => {
                  inFlight += 1;
                  maxInFlight = Math.max(maxInFlight, inFlight);
                  await new Promise((r) => setTimeout(r, task.delayMs));
                  try {
                    if (task.shouldFail) {
                      throw new Error("falha simulada");
                    }
                    completed += 1;
                    return "ok";
                  } finally {
                    inFlight -= 1;
                  }
                },
                { timeoutMs: 10_000, retryMs: 5, platform },
              ),
            ),
          );

          const unexpectedRejections = results.filter(
            (r): r is PromiseRejectedResult =>
              r.status === "rejected" &&
              !(r.reason instanceof Error && r.reason.message === "falha simulada"),
          );
          expect(unexpectedRejections).toEqual([]);
          expect(maxInFlight).toBe(1);
          expect(inFlight).toBe(0);
          expect(completed).toBe(tasks.filter((t) => !t.shouldFail).length);
          expect(results.filter((r) => r.status === "rejected")).toHaveLength(
            tasks.filter((t) => t.shouldFail).length,
          );
        },
      ),
      { numRuns: 15 },
    );
  });

  it("propriedade (fast-check): withKernelMutex no modo TCP avança deterministicamente em EACCES (portas excluídas pelo SO) preservando exclusão mútua", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.string({ minLength: 1, maxLength: 32 }),
        fc.integer({ min: 1, max: 8 }),
        fc.array(
          fc.record({
            delayMs: fc.integer({ min: 1, max: 6 }),
            shouldFail: fc.boolean(),
          }),
          { minLength: 2, maxLength: 5 },
        ),
        async (key, blockedCount, tasks) => {
          const blockedPorts = new Set<number>();
          for (let i = 0; i < blockedCount; i += 1) {
            const ep = resolveKernelMutexEndpoint(key, "darwin", i);
            expect(ep.kind).toBe("tcp");
            if (ep.kind === "tcp") {
              blockedPorts.add(ep.port);
            }
          }
          // Todas as portas bloqueadas devem ser distintas (passo coprimo com o intervalo).
          expect(blockedPorts.size).toBe(blockedCount);

          const activePorts = new Set<number>();
          const acquiredPorts = new Set<number>();
          let inFlight = 0;
          let maxInFlight = 0;

          const listen = async (
            ep: { kind: "ipc"; path: string } | { kind: "tcp"; host: string; port: number },
          ) => {
            if (ep.kind !== "tcp") {
              throw new Error("esperado endpoint TCP");
            }
            if (blockedPorts.has(ep.port)) {
              const err = Object.assign(new Error("EACCES"), { code: "EACCES" });
              throw err;
            }
            if (activePorts.has(ep.port)) {
              const err = Object.assign(new Error("EADDRINUSE"), { code: "EADDRINUSE" });
              throw err;
            }
            activePorts.add(ep.port);
            acquiredPorts.add(ep.port);
            return {
              close(cb?: () => void) {
                activePorts.delete(ep.port);
                cb?.();
              },
            };
          };

          const results = await Promise.allSettled(
            tasks.map((task) =>
              withKernelMutex(
                key,
                async () => {
                  inFlight += 1;
                  maxInFlight = Math.max(maxInFlight, inFlight);
                  await new Promise((r) => setTimeout(r, task.delayMs));
                  try {
                    if (task.shouldFail) {
                      throw new Error("falha simulada");
                    }
                    return "ok";
                  } finally {
                    inFlight -= 1;
                  }
                },
                {
                  timeoutMs: 5_000,
                  retryMs: 2,
                  platform: "darwin",
                  maxTcpPortAttempts: 16,
                  listen,
                },
              ),
            ),
          );

          const unexpectedRejections = results.filter(
            (r): r is PromiseRejectedResult =>
              r.status === "rejected" &&
              !(r.reason instanceof Error && r.reason.message === "falha simulada"),
          );
          expect(unexpectedRejections).toEqual([]);
          // Todos os participantes convergem para a mesma primeira porta livre.
          expect(acquiredPorts.size).toBe(1);
          expect(maxInFlight).toBe(1);
          expect(inFlight).toBe(0);
        },
      ),
      { numRuns: 30 },
    );

    // Se todas as tentativas falharem com EACCES, propaga EACCES sem loop infinito.
    const alwaysEacces = async () => {
      throw Object.assign(new Error("EACCES"), { code: "EACCES" });
    };
    await expect(
      withKernelMutex("all-blocked", async () => "never", {
        platform: "darwin",
        maxTcpPortAttempts: 4,
        listen: alwaysEacces,
      }),
    ).rejects.toMatchObject({ code: "EACCES" });
  });
});
