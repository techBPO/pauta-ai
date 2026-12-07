/**
 * Modelo de embeddings aprovado para a busca semântica local (Spec 006, issue #6).
 *
 * Os parâmetros reproduzem a receita do benchmark (`bench/006-embeddings/benchmark.py`):
 * ONNX FP32 da revisão pinada quantizado em QUInt8 dinâmico (`MatMul` e `Gather`) pelo
 * ONNX Runtime 1.27.0, sem prefixo, até 128 tokens, média dos tokens válidos pela
 * `attention_mask` e normalização L2. Pesos e tokenizer nunca entram no Git: a implantação
 * fornece os arquivos localmente, conferidos por tamanho e SHA-256.
 */
export const EMBEDDING_MODEL = Object.freeze({
  repo: "sentence-transformers/paraphrase-multilingual-MiniLM-L12-v2",
  revision: "e8f8c211226b894fcb81acc59f3b34ba3efd5f42",
  precision: "quint8",
  /** Identidade gravada junto de cada vetor; muda sempre que o vetor mudaria. */
  modelVersion: "minilm-l12-v2-e8f8c211226b-quint8-384",
  dimension: 384,
  maxTokens: 128,
  queryPrefix: "",
  segmentPrefix: "",
  pooling: "mean_masked",
  normalize: "l2",
  onnx: Object.freeze({
    fileName: "ort-1.27.0-matmul-gather-quint8.onnx",
    bytes: 118_167_706,
    sha256: "ec10bf9d11e58c78e7769aa5fef9bca6f162d406911e26f2d3dafd6a704fea11",
  }),
  tokenizer: Object.freeze({
    fileName: "tokenizer.json",
    bytes: 9_081_518,
    sha256: "2c3387be76557bd40970cec13153b3bbf80407865484b209e655e5e4729076b8",
  }),
} as const);

export const EMBEDDING_DIMENSION = EMBEDDING_MODEL.dimension;
export const EMBEDDING_MODEL_VERSION = EMBEDDING_MODEL.modelVersion;

/** Tolerância da norma de um vetor já normalizado (arredondamento Float32). */
const UNIT_NORM_TOLERANCE = 1e-3;

export type EmbeddingRejection = "dimension" | "non_finite" | "zero_norm" | "not_normalized";

export type EmbeddingValidation =
  | { ok: true; vector: Float32Array }
  | { ok: false; reason: EmbeddingRejection };

/**
 * Confere um vetor antes de gravá-lo ou usá-lo numa consulta: exatamente `dimension`
 * posições, todas finitas, norma não nula e unitária. Devolve uma cópia em Float32.
 */
export function validateEmbedding(
  values: ArrayLike<number>,
  dimension: number = EMBEDDING_DIMENSION,
): EmbeddingValidation {
  if (
    values === null ||
    typeof values !== "object" ||
    typeof values.length !== "number" ||
    values.length !== dimension
  ) {
    return { ok: false, reason: "dimension" };
  }
  const vector = new Float32Array(dimension);
  let sum = 0;
  for (let i = 0; i < dimension; i++) {
    const v = values[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      return { ok: false, reason: "non_finite" };
    }
    vector[i] = v;
    sum += v * v;
  }
  if (sum === 0) return { ok: false, reason: "zero_norm" };
  if (Math.abs(Math.sqrt(sum) - 1) > UNIT_NORM_TOLERANCE) {
    return { ok: false, reason: "not_normalized" };
  }
  return { ok: true, vector };
}

/** Normalização L2 em Float32. Lança para vetor nulo ou não finito. */
export function l2Normalize(values: ArrayLike<number>): Float32Array {
  let sum = 0;
  for (let i = 0; i < values.length; i++) {
    const v = Math.fround(values[i] ?? Number.NaN);
    if (!Number.isFinite(v)) throw new RangeError("Vetor com valor não finito.");
    sum += v * v;
  }
  const length = Math.sqrt(sum);
  if (!(length > 0)) throw new RangeError("Vetor nulo não pode ser normalizado.");
  const out = new Float32Array(values.length);
  for (let i = 0; i < values.length; i++) out[i] = Math.fround(values[i] ?? 0) / length;
  return out;
}

/**
 * Média dos estados ocultos de uma sequência considerando só tokens com máscara 1.
 * `hidden` é `[tokens × hiddenSize]` em ordem linha a linha.
 */
export function meanPoolMasked(
  hidden: ArrayLike<number>,
  attentionMask: ArrayLike<number | bigint>,
  tokens: number,
  hiddenSize: number,
): Float32Array {
  if (hidden.length < tokens * hiddenSize || attentionMask.length < tokens) {
    throw new RangeError("Dimensões inconsistentes no agrupamento.");
  }
  const sums = new Float64Array(hiddenSize);
  let valid = 0;
  for (let t = 0; t < tokens; t++) {
    if (Number(attentionMask[t]) !== 1) continue;
    valid++;
    const base = t * hiddenSize;
    for (let h = 0; h < hiddenSize; h++) sums[h] = (sums[h] ?? 0) + (hidden[base + h] ?? 0);
  }
  if (valid === 0) throw new RangeError("Sequência sem tokens válidos.");
  const out = new Float32Array(hiddenSize);
  for (let h = 0; h < hiddenSize; h++) out[h] = (sums[h] ?? 0) / valid;
  return out;
}

/** Literal textual aceito por `::vector` no pgvector. */
export function formatPgVector(values: ArrayLike<number>): string {
  const parts: string[] = [];
  for (let i = 0; i < values.length; i++) {
    const v = values[i];
    if (typeof v !== "number" || !Number.isFinite(v)) {
      throw new RangeError("Vetor com valor não finito.");
    }
    parts.push(String(v));
  }
  return `[${parts.join(",")}]`;
}
