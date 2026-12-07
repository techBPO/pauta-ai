import { createHash } from "node:crypto";
import { lstat, open, realpath } from "node:fs/promises";
import { availableParallelism } from "node:os";
import { basename, isAbsolute, join } from "node:path";
import { Tokenizer } from "@huggingface/tokenizers";
import { EMBEDDING_MODEL, l2Normalize, meanPoolMasked } from "@pauta/shared";
import * as ort from "onnxruntime-node";
import { EmbeddingError, type EmbeddingProvider } from "./embeddings.ts";

export interface PinnedArtifact {
  fileName: string;
  bytes: number;
  sha256: string;
}

export interface LocalModelSpec {
  modelVersion: string;
  dimension: number;
  maxTokens: number;
  onnx: PinnedArtifact;
  tokenizer: PinnedArtifact;
}

/** Teto rígido de textos por inferência, independente do lote pedido. */
export const LOCAL_EMBEDDING_MAX_BATCH = 32;

/**
 * Lê um artefato pinado de `directory` e confere tamanho e SHA-256 sobre os mesmos bytes que
 * serão carregados (sem janela entre verificação e uso). Recusa diretório relativo, nome com
 * separador, link simbólico e qualquer coisa que não seja arquivo regular.
 */
export async function readPinnedArtifact(
  directory: string,
  artifact: PinnedArtifact,
): Promise<Buffer> {
  if (!isAbsolute(directory)) throw new EmbeddingError("embedding_artifact_invalid");
  if (basename(artifact.fileName) !== artifact.fileName || artifact.fileName.startsWith(".")) {
    throw new EmbeddingError("embedding_artifact_invalid");
  }
  let root: string;
  try {
    root = await realpath(directory);
  } catch {
    throw new EmbeddingError("embedding_artifact_invalid");
  }
  const path = join(root, artifact.fileName);
  try {
    const info = await lstat(path);
    if (info.isSymbolicLink() || !info.isFile() || info.size !== artifact.bytes) {
      throw new EmbeddingError("embedding_artifact_invalid");
    }
    const handle = await open(path, "r");
    try {
      const opened = await handle.stat();
      if (!opened.isFile() || opened.size !== artifact.bytes) {
        throw new EmbeddingError("embedding_artifact_invalid");
      }
      const buffer = Buffer.alloc(artifact.bytes);
      let offset = 0;
      while (offset < artifact.bytes) {
        const { bytesRead } = await handle.read(buffer, offset, artifact.bytes - offset, offset);
        if (bytesRead === 0) break;
        offset += bytesRead;
      }
      if (offset !== artifact.bytes) throw new EmbeddingError("embedding_artifact_invalid");
      const digest = createHash("sha256").update(buffer).digest("hex");
      if (digest !== artifact.sha256) throw new EmbeddingError("embedding_artifact_invalid");
      return buffer;
    } finally {
      await handle.close();
    }
  } catch (err) {
    if (err instanceof EmbeddingError) throw err;
    throw new EmbeddingError("embedding_artifact_invalid");
  }
}

interface TokenizerJson {
  added_tokens?: Array<{ id: number; content: string }>;
}

function specialId(json: TokenizerJson, content: string): number {
  const id = json.added_tokens?.find((t) => t.content === content)?.id;
  if (typeof id !== "number") throw new EmbeddingError("embedding_artifact_invalid");
  return id;
}

/**
 * MiniLM multilíngue em QUInt8 no ONNX Runtime CPU, com tokenizer local. Reproduz a receita
 * do benchmark: sem prefixo, até `maxTokens` (início `<s>`, fim `</s>`), média mascarada dos
 * estados ocultos e normalização L2.
 *
 * Por padrão cada texto roda sozinho, sem padding. A quantização dinâmica QUInt8 calcula a
 * escala das ativações sobre o tensor inteiro, então vizinhos de lote e padding mudariam o
 * vetor de um mesmo texto (cosseno ≈ 0,994 no corpus). Rodar por texto deixa o vetor função
 * só do texto, o que mantém reindexação e consulta determinísticas. `padBatches: true`
 * reproduz o lote com padding do benchmark e existe só para a prova de paridade.
 */
export class LocalOnnxEmbeddingProvider implements EmbeddingProvider {
  readonly modelVersion: string;
  private readonly session: ort.InferenceSession;
  private readonly tokenizer: Tokenizer;
  private readonly spec: LocalModelSpec;
  private readonly padId: number;
  private readonly eosId: number;
  private readonly padBatches: boolean;
  private closed = false;

  private constructor(
    session: ort.InferenceSession,
    tokenizer: Tokenizer,
    spec: LocalModelSpec,
    padId: number,
    eosId: number,
    padBatches: boolean,
  ) {
    this.session = session;
    this.tokenizer = tokenizer;
    this.spec = spec;
    this.padId = padId;
    this.eosId = eosId;
    this.modelVersion = spec.modelVersion;
    this.padBatches = padBatches;
  }

  static async load(
    directory: string,
    options: { spec?: LocalModelSpec; threads?: number; padBatches?: boolean } = {},
  ): Promise<LocalOnnxEmbeddingProvider> {
    const spec = options.spec ?? EMBEDDING_MODEL;
    const tokenizerBytes = await readPinnedArtifact(directory, spec.tokenizer);
    const modelBytes = await readPinnedArtifact(directory, spec.onnx);

    let json: TokenizerJson;
    let tokenizer: Tokenizer;
    try {
      json = JSON.parse(tokenizerBytes.toString("utf8")) as TokenizerJson;
      tokenizer = new Tokenizer(json as never, {});
    } catch {
      throw new EmbeddingError("embedding_artifact_invalid");
    }
    const padId = specialId(json, "<pad>");
    const eosId = specialId(json, "</s>");

    const threads = Math.max(1, Math.min(options.threads ?? 4, availableParallelism()));
    let session: ort.InferenceSession;
    try {
      session = await ort.InferenceSession.create(new Uint8Array(modelBytes), {
        executionProviders: ["cpu"],
        intraOpNumThreads: threads,
        interOpNumThreads: 1,
      });
    } catch {
      throw new EmbeddingError("embedding_artifact_invalid");
    }
    if (!session.outputNames.includes("last_hidden_state")) {
      await session.release();
      throw new EmbeddingError("embedding_artifact_invalid");
    }
    return new LocalOnnxEmbeddingProvider(
      session,
      tokenizer,
      spec,
      padId,
      eosId,
      options.padBatches === true,
    );
  }

  /** IDs de tokens com o limite do modelo: `<s>` + até `maxTokens - 2` peças + `</s>`. */
  tokenize(text: string): number[] {
    const ids = this.tokenizer.encode(text).ids;
    if (ids.length <= this.spec.maxTokens) return ids;
    return [...ids.slice(0, this.spec.maxTokens - 1), this.eosId];
  }

  async embed(texts: readonly string[]): Promise<Float32Array[]> {
    if (this.closed) throw new EmbeddingError("embedding_inference_failed");
    const out: Float32Array[] = [];
    if (!this.padBatches) {
      for (const text of texts) out.push(...(await this.embedBatch([text])));
      return out;
    }
    for (let start = 0; start < texts.length; start += LOCAL_EMBEDDING_MAX_BATCH) {
      out.push(...(await this.embedBatch(texts.slice(start, start + LOCAL_EMBEDDING_MAX_BATCH))));
    }
    return out;
  }

  private async embedBatch(texts: readonly string[]): Promise<Float32Array[]> {
    const encoded = texts.map((t) => this.tokenize(t));
    const batch = encoded.length;
    const seq = Math.max(...encoded.map((ids) => ids.length));
    const inputIds = new BigInt64Array(batch * seq).fill(BigInt(this.padId));
    const mask = new BigInt64Array(batch * seq);
    for (const [row, ids] of encoded.entries()) {
      for (const [col, id] of ids.entries()) {
        inputIds[row * seq + col] = BigInt(id);
        mask[row * seq + col] = 1n;
      }
    }
    const feeds: Record<string, ort.Tensor> = {};
    for (const name of this.session.inputNames) {
      if (name === "input_ids") feeds[name] = new ort.Tensor("int64", inputIds, [batch, seq]);
      else if (name === "attention_mask") feeds[name] = new ort.Tensor("int64", mask, [batch, seq]);
      else if (name === "token_type_ids") {
        feeds[name] = new ort.Tensor("int64", new BigInt64Array(batch * seq), [batch, seq]);
      } else throw new EmbeddingError("embedding_artifact_invalid");
    }

    let hidden: ort.Tensor;
    try {
      const result = await this.session.run(feeds, ["last_hidden_state"]);
      const value = result.last_hidden_state;
      if (!value) throw new EmbeddingError("embedding_inference_failed");
      hidden = value;
    } catch {
      throw new EmbeddingError("embedding_inference_failed");
    }
    const [b, s, h] = hidden.dims;
    if (b !== batch || s !== seq || h !== this.spec.dimension) {
      throw new EmbeddingError("embedding_inference_failed");
    }
    const data = hidden.data as Float32Array;
    return encoded.map((_, row) => {
      const slice = data.subarray(row * seq * h, (row + 1) * seq * h);
      const rowMask = mask.subarray(row * seq, (row + 1) * seq);
      return l2Normalize(meanPoolMasked(slice, rowMask, seq, h));
    });
  }

  async close(): Promise<void> {
    if (this.closed) return;
    this.closed = true;
    await this.session.release();
  }
}
