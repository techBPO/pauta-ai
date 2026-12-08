import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { loadApiConfig } from "../config.ts";
import { hashPassword, verifyPassword } from "./password.ts";
import {
  generateRefreshToken,
  hashRefreshToken,
  signAccessToken,
  verifyAccessToken,
} from "./tokens.ts";

const VALID_SECRET = "0123456789abcdef0123456789abcdef";

describe("@pauta/api security primitives", () => {
  it("loadApiConfig exige DATABASE_URL e PAUTA_AUTH_SECRET com pelo menos 32 bytes", () => {
    expect(() => loadApiConfig({})).toThrow(/DATABASE_URL/);
    expect(() =>
      loadApiConfig({ DATABASE_URL: "postgresql://pauta:dev@127.0.0.1:5432/pauta" }),
    ).toThrow(/PAUTA_AUTH_SECRET/);
    expect(() =>
      loadApiConfig({
        DATABASE_URL: "postgresql://pauta:dev@127.0.0.1:5432/pauta",
        PAUTA_AUTH_SECRET: "curto-demais",
      }),
    ).toThrow(/32/);

    const cfg = loadApiConfig({
      DATABASE_URL: "postgresql://pauta:dev@127.0.0.1:5432/pauta",
      PAUTA_AUTH_SECRET: VALID_SECRET,
    });
    expect(cfg.host).toBe("127.0.0.1");
    expect(cfg.port).toBe(3333);
    expect(cfg.accessTokenTtlSec).toBe(900);
    expect(cfg.refreshGraceWindowSec).toBe(15);
    // Sem diretório de modelo, a busca semântica fica desligada (só busca textual).
    expect(cfg.embeddingModelDir).toBeUndefined();
  });

  it("loadApiConfig aceita só caminho absoluto para o modelo local de embeddings", () => {
    const base = {
      DATABASE_URL: "postgresql://pauta:dev@127.0.0.1:5432/pauta",
      PAUTA_AUTH_SECRET: VALID_SECRET,
    };
    const absolute = process.platform === "win32" ? "C:\\modelos\\minilm" : "/srv/modelos/minilm";
    expect(
      loadApiConfig({ ...base, PAUTA_EMBEDDING_MODEL_DIR: `  ${absolute}  ` }).embeddingModelDir,
    ).toBe(absolute);
    expect(loadApiConfig({ ...base, PAUTA_EMBEDDING_MODEL_DIR: "   " }).embeddingModelDir).toBe(
      undefined,
    );
    for (const invalid of ["modelos/minilm", "./minilm", "..\\minilm"]) {
      expect(() => loadApiConfig({ ...base, PAUTA_EMBEDDING_MODEL_DIR: invalid })).toThrow(
        /PAUTA_EMBEDDING_MODEL_DIR/,
      );
    }
  });

  it("hashPassword/verifyPassword usa scrypt com salt único por chamada e rejeita senha errada ou hash corrompido", async () => {
    const h1 = await hashPassword("SenhaSuperForte!2026");
    const h2 = await hashPassword("SenhaSuperForte!2026");
    expect(h1).not.toBe(h2);
    expect(h1).not.toContain("SenhaSuperForte!2026");
    expect(await verifyPassword("SenhaSuperForte!2026", h1)).toBe(true);
    expect(await verifyPassword("SenhaSuperForte!2026", h2)).toBe(true);
    expect(await verifyPassword("OutraSenha!2026", h1)).toBe(false);
    expect(await verifyPassword("SenhaSuperForte!2026", "formato-invalido")).toBe(false);
  });

  it("signAccessToken/verifyAccessToken rejeita assinatura adulterada, alg=none, segredo errado e token expirado", () => {
    const nowSec = 1_765_000_000;
    const { token, expiresAt } = signAccessToken(
      { userId: "u-1", sessionId: "s-1", ttlSec: 900, nowSec },
      VALID_SECRET,
    );
    expect(expiresAt).toBe(new Date((nowSec + 900) * 1000).toISOString());

    const claims = verifyAccessToken(token, VALID_SECRET, nowSec + 10);
    expect(claims).not.toBeNull();
    expect(claims?.sub).toBe("u-1");
    expect(claims?.sid).toBe("s-1");

    // Expirado
    expect(verifyAccessToken(token, VALID_SECRET, nowSec + 900)).toBeNull();
    // Segredo diferente
    expect(verifyAccessToken(token, "fedcba9876543210fedcba9876543210", nowSec + 10)).toBeNull();
    // Payload adulterado
    const parts = token.split(".");
    const tamperedPayload = Buffer.from(
      JSON.stringify({
        iss: "pauta-api",
        aud: "pauta-clients",
        sub: "u-admin",
        sid: "s-1",
        jti: "x",
        iat: nowSec,
        exp: nowSec + 900,
      }),
    ).toString("base64url");
    expect(
      verifyAccessToken(`${parts[0]}.${tamperedPayload}.${parts[2]}`, VALID_SECRET, nowSec),
    ).toBeNull();

    // alg: none
    const noneHeader = Buffer.from(JSON.stringify({ alg: "none", typ: "JWT" })).toString(
      "base64url",
    );
    expect(verifyAccessToken(`${noneHeader}.${parts[1]}.`, VALID_SECRET, nowSec)).toBeNull();
  });

  it("propriedade (fast-check): refresh token sempre tem entropia única e hash SHA-256 diferente do plaintext", () => {
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 100 }), () => {
        const t1 = generateRefreshToken();
        const t2 = generateRefreshToken();
        expect(t1).not.toBe(t2);
        const hash = hashRefreshToken(t1);
        expect(hash).toMatch(/^[a-f0-9]{64}$/);
        expect(hash).not.toBe(t1);
        expect(hashRefreshToken(t1)).toBe(hash);
      }),
      { numRuns: 40 },
    );
  });
});
