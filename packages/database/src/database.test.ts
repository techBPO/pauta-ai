import { spawnSync } from "node:child_process";
import { resolve } from "node:path";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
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
});
