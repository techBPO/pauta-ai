import { createServer } from "node:net";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  checkTcpReachable,
  collectExtraDatabaseUrls,
  findForbiddenPrismaConnections,
  parseDisposablePostgresTarget,
  planDatabaseVerifySteps,
} from "./db-verify.mjs";

describe("parseDisposablePostgresTarget", () => {
  it("aceita URLs PostgreSQL descartáveis em loopback e host de serviço local", () => {
    expect(
      parseDisposablePostgresTarget("postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_test"),
    ).toEqual({
      host: "127.0.0.1",
      port: 5432,
      database: "pauta_test",
    });

    expect(parseDisposablePostgresTarget("postgres://pauta:dev@localhost/pauta_dev")).toEqual({
      host: "localhost",
      port: 5432,
      database: "pauta_dev",
    });

    expect(parseDisposablePostgresTarget("postgresql://pauta:dev@postgres:5433/pauta_ci")).toEqual({
      host: "postgres",
      port: 5433,
      database: "pauta_ci",
    });

    expect(parseDisposablePostgresTarget("postgresql://pauta:dev@[::1]:5432/pauta_v6")).toEqual({
      host: "::1",
      port: 5432,
      database: "pauta_v6",
    });
  });

  it("rejeita protocolos que não sejam PostgreSQL, URLs inválidas ou sem nome de banco", () => {
    expect(() => parseDisposablePostgresTarget("http://127.0.0.1:5432/pauta")).toThrow(
      /PostgreSQL/i,
    );
    expect(() => parseDisposablePostgresTarget("nao-e-uma-url")).toThrow(/inválida/i);
    expect(() => parseDisposablePostgresTarget("postgresql://pauta:dev@127.0.0.1:5432/")).toThrow(
      /banco/i,
    );
  });

  it("rejeita hosts remotos e overrides de query/multi-host para impedir migrations em banco real (AGENTS.md)", () => {
    expect(() =>
      parseDisposablePostgresTarget("postgresql://user:pass@prod.db.example.com:5432/pauta"),
    ).toThrow(/descartável/i);
    expect(() =>
      parseDisposablePostgresTarget("postgresql://user:pass@10.0.0.5:5432/pauta"),
    ).toThrow(/descartável/i);
    expect(() =>
      parseDisposablePostgresTarget(
        "postgresql://pauta:dev@127.0.0.1:5432/pauta_test?host=db.prod.example.com",
      ),
    ).toThrow(/query|parâmetro/i);
    expect(() =>
      parseDisposablePostgresTarget(
        "postgresql://pauta:dev@127.0.0.1:5432/pauta_test?HOSTADDR=10.0.0.9",
      ),
    ).toThrow(/query|parâmetro/i);
    expect(() =>
      parseDisposablePostgresTarget(
        "postgresql://pauta:dev@127.0.0.1:5432/pauta_test?service=prod",
      ),
    ).toThrow(/query|parâmetro/i);
    expect(() =>
      parseDisposablePostgresTarget("postgresql://pauta:dev@127.0.0.1:5432/pauta_test?port=6432"),
    ).toThrow(/query|parâmetro/i);
    expect(() =>
      parseDisposablePostgresTarget(
        "postgresql://pauta:dev@127.0.0.1:5432,prod.example.com:5432/pauta_test",
      ),
    ).toThrow(/inválida|multi-host|descartável/i);
  });
});

describe("planDatabaseVerifySteps", () => {
  it("retorna mode=none quando não há pacotes de banco nem exigência de CI", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: false,
      hasApiApp: false,
      hasDatabaseMigrateScript: false,
      hasDatabaseIntegrationScript: false,
      hasApiIntegrationScript: false,
      databaseUrl: "",
      requireDbTests: false,
    });

    expect(plan.mode).toBe("none");
    expect(plan.steps).toEqual([]);
  });

  it("retorna mode=probe_only na Fatia 0 quando PAUTA_REQUIRE_DB_TESTS=1 e DATABASE_URL descartável está presente", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: false,
      hasApiApp: false,
      hasDatabaseMigrateScript: false,
      hasDatabaseIntegrationScript: false,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_test",
      requireDbTests: true,
    });

    expect(plan.mode).toBe("probe_only");
    expect(plan.target).toEqual({
      host: "127.0.0.1",
      port: 5432,
      database: "pauta_test",
    });
    expect(plan.steps).toEqual([]);
  });

  it("falha explicitamente quando PAUTA_REQUIRE_DB_TESTS=1 e DATABASE_URL está ausente", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: true,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: true,
      databaseUrl: "   ",
      requireDbTests: true,
    });

    expect(plan.mode).toBe("fail");
    expect(plan.reason).toMatch(/PAUTA_REQUIRE_DB_TESTS=1/);
  });

  it("falha explicitamente quando DATABASE_URL aponta para host remoto mesmo antes de existir pacote de banco", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: false,
      hasApiApp: false,
      hasDatabaseMigrateScript: false,
      hasDatabaseIntegrationScript: false,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:secret@db.production.internal:5432/pauta",
      requireDbTests: false,
    });

    expect(plan.mode).toBe("fail");
    expect(plan.reason).toMatch(/descartável/i);
  });

  it("falha quando PAUTA_REQUIRE_DB_TESTS=1 e packages/database ou apps/api existem sem scripts de integração", () => {
    const missingDbIntegration = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: false,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: false,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_test",
      requireDbTests: true,
    });
    expect(missingDbIntegration.mode).toBe("fail");
    expect(missingDbIntegration.reason).toMatch(/test:integration/);

    const missingMigrate = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: false,
      hasDatabaseMigrateScript: false,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_test",
      requireDbTests: true,
    });
    expect(missingMigrate.mode).toBe("fail");
    expect(missingMigrate.reason).toMatch(/db:migrate:test/);

    const missingApiIntegration = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: true,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_test",
      requireDbTests: true,
    });
    expect(missingApiIntegration.mode).toBe("fail");
    expect(missingApiIntegration.reason).toMatch(/@pauta\/api|apps\/api/);
  });

  it("falha quando variáveis secundárias do Prisma (SHADOW_DATABASE_URL, DIRECT_URL) apontam para host remoto", () => {
    const badShadow = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: false,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:dev@127.0.0.1:5432/pauta_test",
      extraDatabaseUrls: {
        SHADOW_DATABASE_URL: "postgresql://pauta:secret@prod.example.com:5432/shadow",
      },
      requireDbTests: true,
    });
    expect(badShadow.mode).toBe("fail");
    expect(badShadow.reason).toMatch(/SHADOW_DATABASE_URL/);

    const badDirect = planDatabaseVerifySteps({
      hasDatabasePackage: false,
      hasApiApp: false,
      hasDatabaseMigrateScript: false,
      hasDatabaseIntegrationScript: false,
      hasApiIntegrationScript: false,
      databaseUrl: "",
      extraDatabaseUrls: {
        DIRECT_URL: "postgresql://pauta:dev@127.0.0.1:5432/pauta_test?host=prod.example.com",
      },
      requireDbTests: false,
    });
    expect(badDirect.mode).toBe("fail");
    expect(badDirect.reason).toMatch(/DIRECT_URL/);
  });

  it("falha quando schema/config do Prisma declara shadowDatabaseUrl, directUrl ou url fora de DATABASE_URL", () => {
    expect(
      findForbiddenPrismaConnections(
        'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n  shadowDatabaseUrl = env("SHADOW_DATABASE_URL")\n}',
      ),
    ).toEqual(["shadowDatabaseUrl", "env:SHADOW_DATABASE_URL"]);

    expect(
      findForbiddenPrismaConnections(
        "export default defineConfig({ datasource: { directUrl: 'postgresql://prod/db' } })",
      ),
    ).toEqual(["directUrl", "literal:postgres-url"]);

    expect(
      findForbiddenPrismaConnections(
        'datasource db {\n  provider = "postgresql"\n  url = env("PROD_DATABASE_URL")\n}',
      ),
    ).toEqual(["url:non-DATABASE_URL", "env:PROD_DATABASE_URL"]);

    expect(
      findForbiddenPrismaConnections(
        'export default defineConfig({ datasource: { url: "postgresql://prod.example.com:5432/pauta" } })',
      ),
    ).toEqual(["literal:postgres-url", "url:non-DATABASE_URL"]);

    expect(
      findForbiddenPrismaConnections(
        'export default defineConfig({ datasource: { "url": "postgresql://prod.example.com:5432/pauta" } })',
      ),
    ).toContain("url:non-DATABASE_URL");

    expect(
      findForbiddenPrismaConnections(
        "export default defineConfig({ datasource: { ['url']: 'postgresql://prod.example.com:5432/pauta' } })",
      ),
    ).toContain("url:non-DATABASE_URL");

    expect(
      findForbiddenPrismaConnections(
        'const target = process.env.PROD_DB;\nexport default defineConfig({ datasource: { ["url"]: target } });',
      ).length,
    ).toBeGreaterThan(0);

    expect(
      findForbiddenPrismaConnections(
        'export default defineConfig({ datasource: { "shadowDatabaseUrl": env("DATABASE_URL") } })',
      ),
    ).toContain("shadowDatabaseUrl");

    // Allowlist: referências exclusivas a DATABASE_URL passam limpas
    expect(
      findForbiddenPrismaConnections(
        'datasource db {\n  provider = "postgresql"\n  url = env("DATABASE_URL")\n}',
      ),
    ).toEqual([]);
    expect(
      findForbiddenPrismaConnections(
        'export default defineConfig({ datasource: { url: env("DATABASE_URL") } })',
      ),
    ).toEqual([]);
    expect(
      findForbiddenPrismaConnections(
        "export default defineConfig({ datasource: { url: process.env.DATABASE_URL } })",
      ),
    ).toEqual([]);

    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: false,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:dev@127.0.0.1:5432/pauta_test",
      forbiddenPrismaConnections: ["url:non-DATABASE_URL"],
      requireDbTests: true,
    });
    expect(plan.mode).toBe("fail");
    expect(plan.reason).toMatch(/url:non-DATABASE_URL/);
  });

  it("propriedades (fast-check): nunca aprova host remoto, override de query ou datasource fora de DATABASE_URL", () => {
    const allowedHosts = new Set(["127.0.0.1", "localhost", "::1", "postgres", "pauta-postgres"]);
    const remoteHostArb = fc
      .tuple(
        fc.stringMatching(/^[a-z][a-z0-9-]{1,12}$/),
        fc.constantFrom("example.com", "prod.internal", "rds.amazonaws.com", "db.localdomain"),
      )
      .map(([sub, domain]) => `${sub}.${domain}`)
      .filter((host) => !allowedHosts.has(host));

    fc.assert(
      fc.property(remoteHostArb, fc.integer({ min: 1024, max: 65535 }), (host, port) => {
        const url = `postgresql://pauta:dev@${host}:${port}/pauta_test`;
        expect(() => parseDisposablePostgresTarget(url)).toThrow();
      }),
      { numRuns: 50 },
    );

    const forbiddenParamArb = fc.constantFrom(
      "host",
      "HOST",
      "Host",
      "hostaddr",
      "HOSTADDR",
      "port",
      "PORT",
      "service",
      "SERVICE",
    );
    fc.assert(
      fc.property(forbiddenParamArb, remoteHostArb, (param, value) => {
        const url = `postgresql://pauta:dev@127.0.0.1:5432/pauta_test?${param}=${encodeURIComponent(value)}`;
        expect(() => parseDisposablePostgresTarget(url)).toThrow();
      }),
      { numRuns: 50 },
    );

    const otherEnvNameArb = fc
      .stringMatching(/^[A-Z][A-Z0-9_]{2,20}$/)
      .filter((name) => name !== "DATABASE_URL");

    fc.assert(
      fc.property(
        otherEnvNameArb,
        fc.constantFrom("url", '"url"', "'url'", '["url"]', "['url']", "[`url`]"),
        (envName, urlKey) => {
          const schemaContent = `datasource db {\n  provider = "postgresql"\n  url = env("${envName}")\n}`;
          expect(findForbiddenPrismaConnections(schemaContent)).toContain("url:non-DATABASE_URL");

          const configContent = `export default defineConfig({ datasource: { ${urlKey}: process.env.${envName} } });`;
          expect(findForbiddenPrismaConnections(configContent).length).toBeGreaterThan(0);

          const literalConfig = `export default defineConfig({ datasource: { ${urlKey}: "postgresql://u:p@prod.example.com:5432/db" } });`;
          expect(findForbiddenPrismaConnections(literalConfig).length).toBeGreaterThan(0);

          const collected = collectExtraDatabaseUrls({
            [envName]: "postgresql://u:p@prod.example.com:5432/real",
          });
          expect(collected[envName]).toBe("postgresql://u:p@prod.example.com:5432/real");
        },
      ),
      { numRuns: 50 },
    );
  });

  it("falha explicitamente quando DATABASE_URL aponta para host remoto não descartável", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: false,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: false,
      databaseUrl: "postgresql://pauta:secret@db.production.internal:5432/pauta",
      requireDbTests: false,
    });

    expect(plan.mode).toBe("fail");
    expect(plan.reason).toMatch(/descartável/i);
  });

  it("pula com aviso quando pacotes existem mas DATABASE_URL está ausente sem PAUTA_REQUIRE_DB_TESTS", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: true,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: true,
      databaseUrl: undefined,
      requireDbTests: false,
    });

    expect(plan.mode).toBe("skip");
    expect(plan.steps).toEqual([]);
  });

  it("planeja migration e testes de integração na ordem correta quando pacotes e DATABASE_URL existem", () => {
    const plan = planDatabaseVerifySteps({
      hasDatabasePackage: true,
      hasApiApp: true,
      hasDatabaseMigrateScript: true,
      hasDatabaseIntegrationScript: true,
      hasApiIntegrationScript: true,
      databaseUrl: "postgresql://pauta:pauta_dev_local@127.0.0.1:5432/pauta_test",
      requireDbTests: true,
    });

    expect(plan.mode).toBe("run");
    expect(plan.target).toEqual({
      host: "127.0.0.1",
      port: 5432,
      database: "pauta_test",
    });
    expect(plan.steps).toEqual([
      {
        label: "Migrations descartáveis (@pauta/database)",
        args: ["--filter", "@pauta/database", "run", "db:migrate:test"],
      },
      {
        label: "Integração PostgreSQL (@pauta/database)",
        args: ["--filter", "@pauta/database", "run", "test:integration"],
      },
      {
        label: "Integração PostgreSQL (@pauta/api)",
        args: ["--filter", "@pauta/api", "run", "test:integration"],
      },
    ]);
  });
});

describe("checkTcpReachable", () => {
  it("confirma conectividade TCP em porta local aberta", async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("falha ao obter porta local de teste");
    }

    try {
      await expect(
        checkTcpReachable({ host: "127.0.0.1", port: address.port, timeoutMs: 1000 }),
      ).resolves.toBeUndefined();
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }
  });

  it("falha com mensagem clara quando a porta está fechada", async () => {
    const server = createServer();
    await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
    const address = server.address();
    if (!address || typeof address === "string") {
      server.close();
      throw new Error("falha ao obter porta local de teste");
    }
    const closedPort = address.port;
    await new Promise((resolve) => server.close(resolve));

    await expect(
      checkTcpReachable({ host: "127.0.0.1", port: closedPort, timeoutMs: 500 }),
    ).rejects.toThrow(/127\.0\.0\.1/);
  });
});
