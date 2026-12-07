import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createSafeLogger, sanitizeLogPayload } from "./index.ts";

describe("Safe logger (INV-12)", () => {
  it("redige chaves sensíveis de transcrição, notas e credenciais (incluindo bearer) recursivamente", () => {
    const cleaned = sanitizeLogPayload({
      meetingId: "0194f000-0000-7000-8000-000000000001",
      text: "segredo dito na reuniao",
      bearer: "eyJhbGciOiJIUzI1NiJ9.payload",
      bearerToken: "tok_super_secreto",
      nested: {
        transcript: "outro trecho privado",
        apiKey: "dg_live_123456",
        safeCount: 42,
      },
      segments: [{ text: "fala confidencial", startMs: 0, endMs: 1000 }],
    });

    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain("segredo dito na reuniao");
    expect(serialized).not.toContain("eyJhbGciOiJIUzI1NiJ9");
    expect(serialized).not.toContain("tok_super_secreto");
    expect(serialized).not.toContain("outro trecho privado");
    expect(serialized).not.toContain("dg_live_123456");
    expect(serialized).not.toContain("fala confidencial");
    expect(serialized).toContain("0194f000-0000-7000-8000-000000000001");
    expect(serialized).toContain("42");
  });

  it("rejeita event fora do padrão de identificador estático para evitar vazamento no campo event", () => {
    const lines: string[] = [];
    const logger = createSafeLogger((line) => lines.push(line));

    expect(() =>
      logger.info("transcricao secreta falada na reuniao", { meetingId: "1" }),
    ).toThrow();
    expect(lines).toHaveLength(0);
  });

  it("trata referências circulares e objetos Error sem vazar mensagem nem estourar a pilha", () => {
    const circular: Record<string, unknown> = { ok: true };
    circular.self = circular;

    const err = new Error("Bearer sk-segredo-123456");
    const cleaned = sanitizeLogPayload({ circular, err });
    const serialized = JSON.stringify(cleaned);

    expect(serialized).toContain("[CIRCULAR]");
    expect(serialized).toContain('"name":"Error"');
    expect(serialized).not.toContain("sk-segredo-123456");
  });

  it("propriedade INV-12: nenhum valor sob chave sensível aparece na saída serializada do logger", () => {
    const sensitiveKeyArb = fc.constantFrom(
      "text",
      "transcript",
      "segment",
      "segments",
      "note",
      "notes",
      "summary",
      "token",
      "accessToken",
      "refresh_token",
      "bearer",
      "bearerToken",
      "secret",
      "password",
      "passwordHash",
      "authorization",
      "apiKey",
      "api_key",
      "cookie",
      "credential",
    );

    const secretValueArb = fc
      .string({ minLength: 8, maxLength: 60 })
      .filter((s) => !s.includes("[REDACTED]") && s.trim().length >= 8);

    fc.assert(
      fc.property(sensitiveKeyArb, secretValueArb, (key, secretValue) => {
        const lines: string[] = [];
        const logger = createSafeLogger((line) => lines.push(line));

        logger.info("capture.event", {
          [key]: secretValue,
          deep: { [key]: secretValue },
          list: [{ [key]: secretValue }],
        });

        expect(lines).toHaveLength(1);
        expect(lines[0]).not.toContain(secretValue);
      }),
      { numRuns: 150 },
    );
  });
});
