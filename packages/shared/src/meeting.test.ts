import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { filterFinalSegments } from "./meeting.ts";

describe("filterFinalSegments", () => {
  it("mantém apenas segmentos finais preservando ordem e conteúdo", () => {
    const out = filterFinalSegments([
      { id: "s1", text: "parcial", final: false },
      { id: "s2", text: "final 1", final: true },
      { id: "s3", text: "final 2", final: true },
    ]);
    expect(out).toEqual([
      { id: "s2", text: "final 1", final: true },
      { id: "s3", text: "final 2", final: true },
    ]);
  });

  it("propriedade (fast-check): nenhum segmento com final=false passa e a operação é idempotente", () => {
    fc.assert(
      fc.property(
        fc.array(
          fc.record({
            id: fc.string({ minLength: 1, maxLength: 16 }),
            text: fc.string({ maxLength: 80 }),
            final: fc.boolean(),
          }),
        ),
        (segments) => {
          const filtered = filterFinalSegments(segments);
          expect(filtered.every((s) => s.final === true)).toBe(true);
          expect(filtered.length).toBe(segments.filter((s) => s.final).length);
          expect(filterFinalSegments(filtered)).toEqual(filtered);
        },
      ),
    );
  });
});
