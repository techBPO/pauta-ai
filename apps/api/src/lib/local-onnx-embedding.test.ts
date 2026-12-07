import { mkdirSync, mkdtempSync, readFileSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { EMBEDDING_MODEL_VERSION } from "@pauta/shared";
import fc from "fast-check";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { contentSha256, type EmbeddingProvider, embedValidated } from "./embeddings.ts";
import { LocalOnnxEmbeddingProvider, readPinnedArtifact } from "./local-onnx-embedding.ts";

// SHA-256 conhecido de "abc" (FIPS 180-2, exemplo B.1).
const ABC_SHA256 = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

describe("readPinnedArtifact", () => {
  let dir: string;
  beforeAll(() => {
    dir = mkdtempSync(join(tmpdir(), "pauta-artifact-"));
    writeFileSync(join(dir, "pinned.bin"), "abc");
    mkdirSync(join(dir, "pasta.bin"));
  });
  afterAll(() => rmSync(dir, { recursive: true, force: true }));

  const pinned = { fileName: "pinned.bin", bytes: 3, sha256: ABC_SHA256 };

  it("devolve os bytes quando tamanho e SHA-256 conferem", async () => {
    expect((await readPinnedArtifact(dir, pinned)).toString("utf8")).toBe("abc");
  });

  it("recusa tamanho, hash, diretório relativo, nome com caminho, pasta e arquivo ausente", async () => {
    const cases: Array<[string, typeof pinned]> = [
      [dir, { ...pinned, bytes: 4 }],
      [dir, { ...pinned, sha256: "0".repeat(64) }],
      ["relativo/modelo", pinned],
      [dir, { ...pinned, fileName: "../pinned.bin" }],
      [dir, { ...pinned, fileName: "sub/pinned.bin" }],
      [dir, { ...pinned, fileName: "pasta.bin" }],
      [dir, { ...pinned, fileName: "ausente.bin" }],
      [join(dir, "nao-existe"), pinned],
    ];
    for (const [directory, artifact] of cases) {
      await expect(readPinnedArtifact(directory, artifact)).rejects.toMatchObject({
        code: "embedding_artifact_invalid",
      });
    }
  });

  it("recusa link simbólico mesmo apontando para o arquivo correto", async (ctx) => {
    try {
      symlinkSync(join(dir, "pinned.bin"), join(dir, "link.bin"));
    } catch {
      ctx.skip(); // Windows sem privilégio de criar symlink.
    }
    await expect(
      readPinnedArtifact(dir, { ...pinned, fileName: "link.bin" }),
    ).rejects.toMatchObject({ code: "embedding_artifact_invalid" });
  });
});

describe("embedValidated e contentSha256", () => {
  const unit = (i: number) => Array.from({ length: 384 }, (_, j) => (j === i ? 1 : 0));
  const fake = (out: unknown): EmbeddingProvider => ({
    modelVersion: "fake",
    embed: async () => out as number[][],
  });

  it("aceita vetores válidos e rejeita o lote inteiro em qualquer desvio, com código estável", async () => {
    expect(await embedValidated(fake([unit(0), unit(1)]), ["a", "b"])).toHaveLength(2);
    const bad: Array<[unknown, string]> = [
      [[unit(0)], "embedding_count_mismatch"],
      [[unit(0), unit(1).slice(1)], "embedding_dimension"],
      [[unit(0), [...unit(1).slice(1), Number.NaN]], "embedding_non_finite"],
      [[unit(0), new Array(384).fill(0)], "embedding_zero_norm"],
      [[unit(0), unit(1).map((v) => v * 2)], "embedding_not_normalized"],
      ["nao-array", "embedding_count_mismatch"],
    ];
    for (const [out, code] of bad) {
      await expect(embedValidated(fake(out), ["a", "b"])).rejects.toMatchObject({ code });
    }
    expect(await embedValidated(fake([]), [])).toEqual([]);
  });

  it("hash do conteúdo segue o SHA-256 UTF-8 conhecido", () => {
    expect(contentSha256("abc")).toBe(ABC_SHA256);
    fc.assert(
      fc.property(fc.string(), (text) => {
        expect(contentSha256(text)).toMatch(/^[0-9a-f]{64}$/);
        expect(contentSha256(text)).toBe(contentSha256(`${text}`));
      }),
    );
  });
});

/**
 * Paridade com o benchmark aprovado (embeddings.md): roda só com os arquivos pinados em
 * `PAUTA_EMBEDDING_MODEL_DIR`. Os cinco primeiros por pergunta e o Recall@5 vêm do JSON
 * da medição QUInt8 (`pauta-006-formatted-minilm-quint8.json`), não do código.
 */
const modelDir = process.env.PAUTA_EMBEDDING_MODEL_DIR?.trim();
const BENCHMARK_TOP5: Record<string, string[]> = {
  q01: ["s10", "s01", "s06", "s07", "s21"],
  q02: ["s02", "s07", "s14", "s10", "s21"],
  q03: ["s07", "s03", "s11", "s08", "s05"],
  q04: ["s12", "s06", "s22", "s11", "s19"],
  q05: ["s05", "s30", "s27", "s29", "s31"],
  q06: ["s06", "s07", "s10", "s31", "s16"],
  q07: ["s08", "s07", "s27", "s28", "s23"],
  q08: ["s08", "s28", "s27", "s31", "s05"],
  q09: ["s09", "s22", "s10", "s15", "s03"],
  q10: ["s07", "s11", "s08", "s19", "s18"],
  q11: ["s13", "s08", "s05", "s17", "s18"],
  q12: ["s08", "s27", "s31", "s28", "s07"],
  q13: ["s27", "s23", "s11", "s10", "s28"],
  q14: ["s31", "s20", "s19", "s21", "s08"],
  q15: ["s21", "s10", "s22", "s09", "s19"],
  q16: ["s22", "s07", "s10", "s19", "s21"],
  q17: ["s23", "s31", "s10", "s08", "s07"],
  q18: ["s25", "s20", "s26", "s31", "s08"],
  q19: ["s27", "s23", "s26", "s09", "s10"],
  q20: ["s29", "s21", "s10", "s31", "s22"],
  q21: ["s31", "s19", "s10", "s21", "s14"],
  q22: ["s21", "s22", "s10", "s01", "s19"],
  q23: ["s07", "s03", "s22", "s11", "s06"],
  q24: ["s08", "s03", "s28", "s06", "s12"],
  q25: ["s28", "s20", "s03", "s27", "s08"],
  q26: ["s20", "s28", "s12", "s24", "s01"],
  q27: ["s31", "s27", "s32", "s19", "s07"],
  q28: ["s07", "s31", "s18", "s08", "s20"],
};
const BENCHMARK_TOP1_COSINE: Record<string, number> = {
  q01: 0.6246,
  q04: 0.3648,
  q12: 0.5279,
  q24: 0.3024,
  q28: 0.6556,
};

describe.runIf(modelDir)("LocalOnnxEmbeddingProvider com o MiniLM QUInt8 pinado", () => {
  let provider: LocalOnnxEmbeddingProvider;
  let benchmarkBatching: LocalOnnxEmbeddingProvider;
  const corpus = JSON.parse(
    readFileSync(
      resolve(
        dirname(fileURLToPath(import.meta.url)),
        "../../../../bench/006-embeddings/corpus.json",
      ),
      "utf8",
    ),
  ) as {
    segments: Record<string, string>;
    queries: Array<{ id: string; text: string; relevant: string[] }>;
  };

  beforeAll(async () => {
    provider = await LocalOnnxEmbeddingProvider.load(modelDir ?? "");
    benchmarkBatching = await LocalOnnxEmbeddingProvider.load(modelDir ?? "", {
      padBatches: true,
    });
  }, 120_000);
  afterAll(async () => {
    await provider?.close();
    await benchmarkBatching?.close();
  });

  async function rankCorpus(encoder: LocalOnnxEmbeddingProvider) {
    const segmentIds = Object.keys(corpus.segments).sort();
    // Como o benchmark: os 32 trechos num lote, cada pergunta isolada.
    const matrix = await embedValidated(
      encoder,
      segmentIds.map((id) => corpus.segments[id] ?? ""),
    );
    const rows: Array<{
      id: string;
      relevant: string[];
      top5: Array<{ id: string; dot: number }>;
    }> = [];
    for (const query of corpus.queries) {
      const [qv] = await embedValidated(encoder, [query.text]);
      const scored = segmentIds.map((id, si) => {
        const sv = matrix[si] as Float32Array;
        let dot = 0;
        for (let d = 0; d < 384; d++) dot += (sv[d] ?? 0) * (qv?.[d] ?? 0);
        return { id, dot };
      });
      // Mesmo desempate estável do benchmark (argsort estável em ordem decrescente).
      const top5 = scored
        .map((s, i) => ({ ...s, i }))
        .sort((a, b) => b.dot - a.dot || a.i - b.i)
        .slice(0, 5);
      rows.push({ id: query.id, relevant: query.relevant, top5 });
    }
    const answerable = rows.filter((r) => r.relevant.length > 0);
    const recallAt5 =
      answerable
        .map(
          (r) =>
            r.relevant.filter((id) => r.top5.some((s) => s.id === id)).length / r.relevant.length,
        )
        .reduce((a, b) => a + b, 0) / answerable.length;
    return { rows, recallAt5 };
  }

  it("paridade: com o lote do benchmark, reproduz o top-5 de cada pergunta, os cossenos e o Recall@5", async () => {
    const { rows, recallAt5 } = await rankCorpus(benchmarkBatching);
    for (const row of rows) {
      expect([row.id, row.top5.map((s) => s.id)]).toEqual([row.id, BENCHMARK_TOP5[row.id]]);
      const expectedTop1 = BENCHMARK_TOP1_COSINE[row.id];
      if (expectedTop1 !== undefined) {
        expect(Math.abs((row.top5[0]?.dot ?? 0) - expectedTop1)).toBeLessThan(1e-4);
      }
    }
    // 84,8% em embeddings.md (19,5 de 23 perguntas respondíveis).
    expect(recallAt5).toBeCloseTo(0.8478260869565217, 10);
  }, 120_000);

  it("modo de produção (um texto por inferência) mantém o Recall@5 aprovado no corpus pt-BR", async () => {
    expect(provider.modelVersion).toBe(EMBEDDING_MODEL_VERSION);
    const { recallAt5 } = await rankCorpus(provider);
    expect(recallAt5).toBeGreaterThanOrEqual(0.8478260869565217);
  }, 120_000);

  it("trunca em 128 tokens preservando <s> e </s>, como o tokenizer Python com truncation", () => {
    const ids = provider.tokenize(`${"palavra ".repeat(200)}fim`);
    expect(ids).toHaveLength(128);
    expect(ids[0]).toBe(0);
    expect(ids[127]).toBe(2);
    // Valores do tokenizers 0.22.2 em Python com enable_truncation(max_length=128).
    expect(ids.slice(0, 3)).toEqual([0, 113119, 113119]);
    expect(ids.slice(-3)).toEqual([113119, 113119, 2]);
    expect(provider.tokenize("oi")).toEqual([0, 36, 14, 2]);
  });

  it("o vetor de um texto não depende dos vizinhos do lote (reindexação determinística)", async () => {
    const texts = Array.from({ length: 40 }, (_, i) => `Trecho sintético número ${i}.`);
    texts.push("A cópia de segurança fica sete dias.");
    const all = await embedValidated(provider, texts);
    const single = await embedValidated(provider, [texts[40] ?? ""]);
    expect(Array.from(all[40] ?? [])).toEqual(Array.from(single[0] ?? []));
  }, 120_000);
});
