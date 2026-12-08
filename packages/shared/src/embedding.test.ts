import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  EMBEDDING_DIMENSION,
  EMBEDDING_MODEL,
  EMBEDDING_MODEL_VERSION,
  formatPgVector,
  l2Normalize,
  meanPoolMasked,
  validateEmbedding,
} from "./embedding.ts";

const finite = fc.float({ min: -1_000, max: 1_000, noNaN: true, noDefaultInfinity: true });

function norm(values: ArrayLike<number>): number {
  let sum = 0;
  for (let i = 0; i < values.length; i++) sum += (values[i] ?? 0) ** 2;
  return Math.sqrt(sum);
}

describe("modelo de embeddings pinado (Spec 006, issue #6)", () => {
  it("fixa repositório, revisão, precisão, receita, dimensão e artefatos do benchmark aprovado", () => {
    expect(EMBEDDING_MODEL).toEqual({
      repo: "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
      revision: "e8f8c211226b894fcb81acc59f3b34ba3efd5f42",
      precision: "quint8",
      modelVersion: "minilm-l12-v2-e8f8c211226b-quint8-384",
      dimension: 384,
      maxTokens: 128,
      queryPrefix: "",
      segmentPrefix: "",
      pooling: "mean_masked",
      normalize: "l2",
      onnx: {
        fileName: "ort-1.27.0-matmul-gather-quint8.onnx",
        bytes: 118_167_706,
        sha256: "ec10bf9d11e58c78e7769aa5fef9bca6f162d406911e26f2d3dafd6a704fea11",
      },
      tokenizer: {
        fileName: "tokenizer.json",
        bytes: 9_081_518,
        sha256: "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8",
      },
    });
    expect(EMBEDDING_DIMENSION).toBe(384);
    expect(EMBEDDING_MODEL_VERSION).toBe("minilm-l12-v2-e8f8c211226b-quint8-384");
  });
});

describe("validateEmbedding", () => {
  it("propriedade: qualquer vetor finito não nulo de 384 posições normalizado é aceito com norma 1", () => {
    fc.assert(
      fc.property(fc.array(finite, { minLength: 384, maxLength: 384 }), (raw) => {
        fc.pre(norm(raw) > 1e-3);
        const result = validateEmbedding(l2Normalize(raw));
        expect(result.ok).toBe(true);
        if (result.ok) {
          expect(result.vector).toBeInstanceOf(Float32Array);
          expect(result.vector).toHaveLength(384);
          expect(Math.abs(norm(result.vector) - 1)).toBeLessThan(1e-3);
        }
      }),
    );
  });

  it("propriedade: dimensão diferente de 384 é sempre rejeitada", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 800 }).filter((n) => n !== 384),
        (length) => {
          const v = new Array(length).fill(0);
          if (length > 0) v[0] = 1;
          expect(validateEmbedding(v)).toEqual({ ok: false, reason: "dimension" });
        },
      ),
    );
  });

  it("propriedade: NaN, ±Infinity, vetor nulo ou fora da norma unitária são rejeitados", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 383 }),
        fc.constantFrom(Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY),
        (index, bad) => {
          const v = new Array(384).fill(0);
          v[(index + 1) % 384] = 1;
          v[index] = bad;
          expect(validateEmbedding(v)).toEqual({ ok: false, reason: "non_finite" });
        },
      ),
    );
    expect(validateEmbedding(new Array(384).fill(0))).toEqual({ ok: false, reason: "zero_norm" });
    fc.assert(
      fc.property(
        fc.double({ min: 0.01, max: 100, noNaN: true }).filter((s) => Math.abs(s - 1) > 0.01),
        (scale) => {
          const v = new Array(384).fill(0);
          v[7] = scale;
          expect(validateEmbedding(v)).toEqual({ ok: false, reason: "not_normalized" });
        },
      ),
    );
    expect(validateEmbedding("x" as unknown as number[])).toEqual({
      ok: false,
      reason: "dimension",
    });
  });
});

describe("l2Normalize e meanPoolMasked", () => {
  it("propriedade: normalizar é idempotente e preserva a direção", () => {
    fc.assert(
      fc.property(fc.array(finite, { minLength: 1, maxLength: 64 }), (raw) => {
        fc.pre(norm(raw) > 1e-3);
        const once = l2Normalize(raw);
        const twice = l2Normalize(once);
        expect(Math.abs(norm(once) - 1)).toBeLessThan(1e-5);
        for (let i = 0; i < raw.length; i++) {
          expect(twice[i]).toBeCloseTo(once[i] ?? 0, 5);
          // Mesmo sinal de cada componente representável em Float32: a direção não muda.
          if ((once[i] ?? 0) !== 0) {
            expect(Math.sign(once[i] ?? 0)).toBe(Math.sign(Math.fround(raw[i] ?? 0)));
          }
        }
      }),
    );
    expect(() => l2Normalize([0, 0, 0])).toThrow();
  });

  it("média só sobre tokens com attention_mask = 1 (exemplo calculado à mão)", () => {
    // batch 1, 3 tokens, hidden 2; o terceiro token é padding e não pode pesar.
    const hidden = new Float32Array([1, 2, 3, 4, 100, -100]);
    const pooled = meanPoolMasked(hidden, [1, 1, 0], 3, 2);
    expect(Array.from(pooled)).toEqual([2, 3]);
    expect(() => meanPoolMasked(hidden, [0, 0, 0], 3, 2)).toThrow();
  });

  it("propriedade: padding extra não altera o vetor agrupado", () => {
    fc.assert(
      fc.property(
        fc.array(fc.array(finite, { minLength: 4, maxLength: 4 }), { minLength: 1, maxLength: 6 }),
        fc.array(fc.array(finite, { minLength: 4, maxLength: 4 }), { maxLength: 4 }),
        (tokens, padding) => {
          const base = meanPoolMasked(
            Float32Array.from(tokens.flat()),
            tokens.map(() => 1),
            tokens.length,
            4,
          );
          const padded = meanPoolMasked(
            Float32Array.from([...tokens, ...padding].flat()),
            [...tokens.map(() => 1), ...padding.map(() => 0)],
            tokens.length + padding.length,
            4,
          );
          expect(Array.from(padded)).toEqual(Array.from(base));
        },
      ),
    );
  });

  it("formatPgVector serializa no formato textual do pgvector", () => {
    expect(formatPgVector(Float32Array.from([0.5, -0.25, 0]))).toBe("[0.5,-0.25,0]");
    expect(() => formatPgVector([Number.NaN])).toThrow();
  });
});
