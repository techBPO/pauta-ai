import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createSafeLogger, sanitizeLogPayload } from "./index.ts";

describe("Safe logger (INV-12)", () => {
  it("redige chaves sensíveis de transcrição, notas e credenciais recursivamente", () => {
    const cleaned = sanitizeLogPayload({
      meetingId: "0194f000-0000-7000-8000-000000000001",
      text: "segredo dito na reuniao",
      nested: {
        transcript: "outro trecho privado",
        apiKey: "dg_live_123456",
        safeCount: 42,
      },
      segments: [{ text: "fala confidencial", startMs: 0, endMs: 1000 }],
    });

    const serialized = JSON.stringify(cleaned);
    expect(serialized).not.toContain("segredo dito na reuniao");
    expect(serialized).not.toContain("outro trecho privado");
    expect(serialized).not.toContain("dg_live_123456");
    expect(serialized).not.toContain("fala confidencial");
    expect(serialized).toContain("0194f000-0000-7000-8000-000000000001");
    expect(serialized).toContain("42");
  });

  it("propriedade INV-12: nenhum valor sob chave sensível aparece na saída serializada do logger", () => {
    const sensitiveKeyArb = fc.constantFrom(
      "text",
      "transcript",
      "segment",
      "segments",
      "note",
      "notes",
      "token",
      "accessToken",
      "refresh_token",
      "secret",
      "password",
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
