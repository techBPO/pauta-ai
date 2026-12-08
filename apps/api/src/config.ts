import { isAbsolute } from "node:path";
import { readClickupKey, readWebhookKey } from "@pauta/database";

export interface ApiConfig {
  databaseUrl: string;
  authSecret: string;
  host: string;
  port: number;
  accessTokenTtlSec: number;
  refreshTokenTtlSec: number;
  refreshGraceWindowSec: number;
  /**
   * Diretório absoluto com o ONNX QUInt8 e o `tokenizer.json` pinados (Spec 006). Ausente:
   * a busca roda só pelo texto. Nunca há download automático do modelo.
   */
  embeddingModelDir?: string;
  webhookKey?: Buffer;
  clickupKey?: Buffer;
}

const MIN_AUTH_SECRET_BYTES = 32;

export function loadApiConfig(env: Record<string, string | undefined>): ApiConfig {
  const databaseUrl = env.DATABASE_URL?.trim() ?? "";
  if (!databaseUrl) {
    throw new Error("DATABASE_URL é obrigatória para iniciar @pauta/api.");
  }

  const authSecret = env.PAUTA_AUTH_SECRET ?? "";
  if (Buffer.byteLength(authSecret, "utf8") < MIN_AUTH_SECRET_BYTES) {
    throw new Error(
      `PAUTA_AUTH_SECRET é obrigatória e deve ter pelo menos ${MIN_AUTH_SECRET_BYTES} bytes UTF-8.`,
    );
  }

  const host = env.PAUTA_API_HOST?.trim() || "127.0.0.1";
  const rawPort = env.PAUTA_API_PORT?.trim();
  const port = rawPort ? Number.parseInt(rawPort, 10) : 3333;
  if (!Number.isInteger(port) || port <= 0 || port > 65535) {
    throw new Error(`PAUTA_API_PORT inválida: "${rawPort ?? ""}".`);
  }

  const rawModelDir = env.PAUTA_EMBEDDING_MODEL_DIR?.trim();
  if (rawModelDir && !isAbsolute(rawModelDir)) {
    throw new Error("PAUTA_EMBEDDING_MODEL_DIR deve ser um caminho absoluto.");
  }

  return {
    ...(rawModelDir ? { embeddingModelDir: rawModelDir } : {}),
    webhookKey: readWebhookKey(env.PAUTA_WEBHOOK_KEY),
    clickupKey: readClickupKey(env.PAUTA_CLICKUP_KEY),
    databaseUrl,
    authSecret,
    host,
    port,
    accessTokenTtlSec: 15 * 60,
    refreshTokenTtlSec: 30 * 24 * 60 * 60,
    refreshGraceWindowSec: 15,
  };
}
