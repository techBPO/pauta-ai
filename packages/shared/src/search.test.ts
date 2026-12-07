import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  applySnippetBudget,
  normalizeMeetingSelection,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_MEETING_SELECTION_MAX,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_REVALIDATE_MAX_SOURCES,
  SEARCH_SNIPPET_MAX_BYTES,
  SEARCH_TOTAL_MAX_BYTES,
  truncateUtf8,
  utf8ByteLength,
} from "./index.ts";

const encoder = new TextEncoder();

function hasLoneSurrogate(s: string): boolean {
  for (let i = 0; i < s.length; i++) {
    const c = s.charCodeAt(i);
    if (c >= 0xd800 && c <= 0xdbff) {
      const next = s.charCodeAt(i + 1);
      if (!(next >= 0xdc00 && next <= 0xdfff)) return true;
      i++;
    } else if (c >= 0xdc00 && c <= 0xdfff) {
      return true;
    }
  }
  return false;
}

describe("contrato de busca (Spec 006 — Fatia 1)", () => {
  it("fixa os limites do contrato com folga para um turno do Codex", () => {
    expect(SEARCH_QUERY_MAX_CHARS).toBe(500);
    expect(SEARCH_LIMIT_DEFAULT).toBe(8);
    expect(SEARCH_LIMIT_MAX).toBe(12);
    expect(SEARCH_SNIPPET_MAX_BYTES).toBe(1_200);
    expect(SEARCH_TOTAL_MAX_BYTES).toBe(8_000);
    expect(SEARCH_REVALIDATE_MAX_SOURCES).toBe(SEARCH_LIMIT_MAX);
  });

  it("mede bytes UTF-8 e corta só em fronteira de caractere", () => {
    expect(utf8ByteLength("ação")).toBe(6);
    expect(truncateUtf8("ação", 3)).toEqual({ text: "aç", truncated: true });
    expect(truncateUtf8("ação", 6)).toEqual({ text: "ação", truncated: false });
    expect(truncateUtf8("😀x", 3)).toEqual({ text: "", truncated: true });
    expect(truncateUtf8("😀x", 4)).toEqual({ text: "😀", truncated: true });
  });

  it("propriedade: o corte é prefixo, cabe no limite, é máximo e nunca deixa surrogate solto", () => {
    fc.assert(
      fc.property(fc.string({ unit: "grapheme", maxLength: 80 }), fc.nat(200), (text, max) => {
        const { text: out, truncated } = truncateUtf8(text, max);
        expect(text.startsWith(out)).toBe(true);
        expect(encoder.encode(out).length).toBeLessThanOrEqual(max);
        expect(hasLoneSurrogate(out)).toBe(false);
        expect(truncated).toBe(out !== text);
        if (truncated) {
          const nextCodePoint = String.fromCodePoint(text.codePointAt(out.length) ?? 0);
          expect(encoder.encode(out + nextCodePoint).length).toBeGreaterThan(max);
        }
      }),
    );
  });

  it("aplica o orçamento por item e total preservando a ordem do ranking", () => {
    const items = [
      { id: "a", text: "x".repeat(10) },
      { id: "b", text: "é".repeat(10) },
      { id: "c", text: "y".repeat(10) },
    ];
    expect(applySnippetBudget(items, { perItemBytes: 8, totalBytes: 14 })).toEqual([
      { id: "a", text: "x".repeat(8), truncated: true },
      { id: "b", text: "é".repeat(3), truncated: true },
    ]);
  });

  it("propriedade: o orçamento nunca excede limites, não gera trecho vazio e mantém a ordem", () => {
    fc.assert(
      fc.property(
        fc.array(fc.string({ unit: "grapheme", minLength: 1, maxLength: 40 }), { maxLength: 15 }),
        fc.integer({ min: 1, max: 60 }),
        fc.integer({ min: 0, max: 300 }),
        (texts, perItemBytes, totalBytes) => {
          const items = texts.map((text, idx) => ({ id: `s${idx}`, text }));
          const out = applySnippetBudget(items, { perItemBytes, totalBytes });
          let total = 0;
          let cursor = 0;
          for (const item of out) {
            const bytes = utf8ByteLength(item.text);
            expect(bytes).toBeGreaterThan(0);
            expect(bytes).toBeLessThanOrEqual(perItemBytes);
            total += bytes;
            const originalIdx = items.findIndex((i) => i.id === item.id);
            expect(originalIdx).toBeGreaterThanOrEqual(cursor);
            cursor = originalIdx + 1;
            expect(items[originalIdx]?.text.startsWith(item.text)).toBe(true);
          }
          expect(total).toBeLessThanOrEqual(totalBytes);
        },
      ),
    );
  });
});

describe("seleção de reuniões da busca (Spec 006 — Fatia 2)", () => {
  it("fixa o teto da seleção explícita em 5 reuniões", () => {
    expect(SEARCH_MEETING_SELECTION_MAX).toBe(5);
  });

  it("deduplica preservando a ordem da primeira ocorrência", () => {
    expect(normalizeMeetingSelection(["m-b", "m-a", "m-b", "m-c", "m-a"])).toEqual([
      "m-b",
      "m-a",
      "m-c",
    ]);
    expect(normalizeMeetingSelection([])).toEqual([]);
  });

  it("propriedade: a seleção normalizada é idempotente, sem repetição e com o mesmo conjunto", () => {
    fc.assert(
      fc.property(fc.array(fc.constantFrom("m-1", "m-2", "m-3", "m-4", "m-5", "m-6")), (ids) => {
        const out = normalizeMeetingSelection(ids);
        expect(new Set(out).size).toBe(out.length);
        expect(new Set(out)).toEqual(new Set(ids));
        expect(normalizeMeetingSelection(out)).toEqual(out);
        // Ordem estável: cada item aparece na posição da primeira ocorrência relativa.
        const firsts = ids.filter((id, idx) => ids.indexOf(id) === idx);
        expect(out).toEqual(firsts);
      }),
    );
  });
});
