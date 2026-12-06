import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { deduplicateWordWindows, type TimedWord } from "./index.ts";

describe("Word-level window deduplication (INV-01)", () => {
  it("remove sobreposição exata de palavras na fronteira entre duas janelas", () => {
    const window1: TimedWord[] = [
      { word: "vamos", startMs: 0, endMs: 400 },
      { word: "fechar", startMs: 420, endMs: 800 },
      { word: "a", startMs: 820, endMs: 950 },
      { word: "spec", startMs: 960, endMs: 1400 },
    ];
    const window2: TimedWord[] = [
      { word: "a", startMs: 830, endMs: 960 },
      { word: "spec", startMs: 970, endMs: 1410 },
      { word: "hoje", startMs: 1450, endMs: 1900 },
    ];

    const merged = deduplicateWordWindows([window1, window2]);
    expect(merged.map((w) => w.word)).toEqual(["vamos", "fechar", "a", "spec", "hoje"]);
  });

  it("ignora pontuação e maiúsculas ao detectar sobreposição na fronteira", () => {
    const window1: TimedWord[] = [
      { word: "Certo,", startMs: 0, endMs: 500 },
      { word: "amanhã", startMs: 520, endMs: 1000 },
    ];
    const window2: TimedWord[] = [
      { word: "amanhã.", startMs: 510, endMs: 1010 },
      { word: "publicamos", startMs: 1050, endMs: 1700 },
    ];

    const merged = deduplicateWordWindows([window1, window2]);
    expect(merged.map((w) => w.word)).toEqual(["Certo,", "amanhã", "publicamos"]);
  });

  it("propriedade INV-01: saída deduplicada nunca tem timestamps sobrepostos nem invertidos", () => {
    const wordPool = ["reunião", "pauta", "prazo", "modelo", "local", "teste", "ok", "amanhã"];

    const windowArb = fc
      .array(
        fc.record({
          word: fc.constantFrom(...wordPool),
          gap: fc.nat({ max: 400 }),
          duration: fc.integer({ min: 50, max: 600 }),
        }),
        { minLength: 1, maxLength: 12 },
      )
      .map((items) => {
        let cursor = 0;
        return items.map(({ word, gap, duration }) => {
          const startMs = cursor + gap;
          const endMs = startMs + duration;
          cursor = endMs;
          return { word, startMs, endMs };
        });
      });

    fc.assert(
      fc.property(fc.array(windowArb, { minLength: 1, maxLength: 6 }), (windows) => {
        // Desloca cada janela simulando sobreposição parcial de janelas deslizantes
        const shifted = windows.map((w, idx) => {
          const offset = idx * 1200;
          return w.map((item) => ({
            ...item,
            startMs: item.startMs + offset,
            endMs: item.endMs + offset,
          }));
        });

        const result = deduplicateWordWindows(shifted);
        for (let i = 0; i < result.length; i++) {
          const current = result[i];
          expect(current).toBeDefined();
          if (!current) continue;
          expect(current.startMs).toBeLessThanOrEqual(current.endMs);
          if (i > 0) {
            const prev = result[i - 1];
            expect(prev).toBeDefined();
            if (!prev) continue;
            expect(prev.endMs).toBeLessThanOrEqual(current.startMs);
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});
