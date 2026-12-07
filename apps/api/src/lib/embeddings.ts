import { createHash } from "node:crypto";
import { EMBEDDING_DIMENSION, type EmbeddingRejection, validateEmbedding } from "@pauta/shared";

/**
 * Gera vetores localmente (Spec 006). Nunca chama a rede: a implementação real roda o
 * ONNX Runtime na CPU com arquivos já presentes no disco. Testes injetam uma implementação
 * determinística em `buildServer`.
 */
export interface EmbeddingProvider {
  /** Identidade gravada em `segment_embeddings.model_version`. */
  readonly modelVersion: string;
  embed(texts: readonly string[]): Promise<ArrayLike<number>[]>;
  close?(): Promise<void>;
}

export type EmbeddingErrorCode =
  | "embedding_count_mismatch"
  | `embedding_${EmbeddingRejection}`
  | "embedding_artifact_invalid"
  | "embedding_inference_failed";

/** Erro com código estável. A mensagem nunca carrega texto de entrada ou vetor (INV-12). */
export class EmbeddingError extends Error {
  readonly code: EmbeddingErrorCode;
  constructor(code: EmbeddingErrorCode) {
    super(code);
    this.name = "EmbeddingError";
    this.code = code;
  }
}

/** Código seguro para log: nunca a mensagem ou a pilha de um erro arbitrário. */
export function embeddingErrorCode(err: unknown): string {
  if (err instanceof EmbeddingError) return err.code;
  if (err instanceof Error) return err.name;
  return "unknown";
}

/**
 * Chama o provedor e valida cada vetor devolvido: mesma quantidade de entradas, 384
 * posições finitas, norma não nula e unitária. Qualquer desvio rejeita o lote inteiro.
 */
export async function embedValidated(
  provider: EmbeddingProvider,
  texts: readonly string[],
): Promise<Float32Array[]> {
  if (texts.length === 0) return [];
  const raw = await provider.embed(texts);
  if (!Array.isArray(raw) || raw.length !== texts.length) {
    throw new EmbeddingError("embedding_count_mismatch");
  }
  return raw.map((values) => {
    const result = validateEmbedding(values, EMBEDDING_DIMENSION);
    if (!result.ok) throw new EmbeddingError(`embedding_${result.reason}`);
    return result.vector;
  });
}

/** SHA-256 hexadecimal do texto em UTF-8; o mesmo que `encode(sha256(convert_to(t, 'UTF8')), 'hex')`. */
export function contentSha256(text: string): string {
  return createHash("sha256").update(text, "utf8").digest("hex");
}
