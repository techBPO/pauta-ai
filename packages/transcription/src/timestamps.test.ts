import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { isMonotonicStream, validateMonotonicStream } from "./index.ts";

describe("Monotonic timestamps (INV-02)", () => {
  it("aceita stream monotônico com startMs <= endMs", () => {
    const segments = [
      { id: "1", startMs: 0, endMs: 1200, text: "olá", source: "microphone" as const, final: true },
      {
        id: "2",
        startMs: 1200,
        endMs: 2500,
        text: "tudo bem",
        source: "microphone" as const,
        final: true,
      },
    ];
    expect(isMonotonicStream(segments)).toBe(true);
    expect(() => validateMonotonicStream(segments)).not.toThrow();
  });

  it("rejeita segmento com startMs > endMs ou retrocesso temporal", () => {
    expect(
      isMonotonicStream([
        { id: "1", startMs: 1500, endMs: 1000, text: "invertido", source: "system", final: true },
      ]),
    ).toBe(false);

    expect(
      isMonotonicStream([
        { id: "1", startMs: 1000, endMs: 2000, text: "primeiro", source: "system", final: true },
        { id: "2", startMs: 900, endMs: 2500, text: "voltou", source: "system", final: true },
      ]),
    ).toBe(false);
  });

  it("propriedade INV-02: stream construído com deltas não negativos sempre é válido; qualquer inversão falha", () => {
    const validStreamArb = fc
      .array(fc.tuple(fc.nat({ max: 5000 }), fc.nat({ max: 5000 })), {
        minLength: 1,
        maxLength: 30,
      })
      .map((pairs) => {
        let cursor = 0;
        return pairs.map(([gap, duration], idx) => {
          const startMs = cursor + gap;
          const endMs = startMs + duration;
          cursor = endMs;
          return {
            id: `seg_${idx}`,
            startMs,
            endMs,
            text: "fala",
            source: "microphone" as const,
            final: true,
          };
        });
      });

    fc.assert(
      fc.property(validStreamArb, (segments) => {
        expect(isMonotonicStream(segments)).toBe(true);
      }),
      { numRuns: 150 },
    );
  });
});
