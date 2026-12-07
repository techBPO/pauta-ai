import { describe, expect, it } from "vitest";
import { createDatabaseClient, normalizeEmail } from "./index.ts";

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
});
