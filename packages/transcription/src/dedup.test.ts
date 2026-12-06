import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { deduplicateWordWindows, type TimedWord } from "./index.ts";

describe("Word-level window deduplication (INV-01)", () => {
  it("remove sobreposição exata de palavras na fronteira temporal entre duas janelas", () => {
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

  it("preserva palavras repetidas legítimas quando estão separadas no tempo", () => {
    const window1: TimedWord[] = [
      { word: "sim", startMs: 0, endMs: 300 },
      { word: "ok", startMs: 400, endMs: 700 },
    ];
    const window2: TimedWord[] = [
      { word: "ok", startMs: 3000, endMs: 3400 },
      { word: "fechado", startMs: 3500, endMs: 4000 },
    ];

    const merged = deduplicateWordWindows([window1, window2]);
    expect(merged.map((w) => w.word)).toEqual(["sim", "ok", "ok", "fechado"]);
  });

  it("não considera tokens só de pontuação como sobreposição de palavras", () => {
    const window1: TimedWord[] = [
      { word: "pronto", startMs: 0, endMs: 400 },
      { word: "...", startMs: 420, endMs: 500 },
    ];
    const window2: TimedWord[] = [
      { word: "—", startMs: 520, endMs: 600 },
      { word: "seguimos", startMs: 650, endMs: 1100 },
    ];

    const merged = deduplicateWordWindows([window1, window2]);
    expect(merged.map((w) => w.word)).toEqual(["pronto", "...", "—", "seguimos"]);
  });

  it("propriedade INV-01: janelas sobrepostas de uma fala contínua preservam exatamente a sequência original sem sobreposição", () => {
    const wordPool = ["reunião", "pauta", "prazo", "modelo", "local", "teste", "ok", "amanhã"];

    const speechArb = fc
      .array(
        fc.record({
          word: fc.constantFrom(...wordPool),
          gap: fc.integer({ min: 40, max: 300 }),
          duration: fc.integer({ min: 150, max: 400 }),
        }),
        { minLength: 4, maxLength: 18 },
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
      fc.property(speechArb, fc.integer({ min: 1, max: 3 }), (speech, overlapWords) => {
        const mid = Math.max(overlapWords, Math.floor(speech.length / 2));
        const window1 = speech.slice(0, mid);
        const window2 = speech.slice(Math.max(0, mid - overlapWords));

        const result = deduplicateWordWindows([window1, window2]);
        expect(result.map((w) => w.word)).toEqual(speech.map((w) => w.word));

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
