import { createDatabaseClient } from "@pauta/database";
import { createSafeLogger } from "@pauta/shared";
import { type ApiConfig, loadApiConfig } from "./config.ts";
import { type EmbeddingProvider, embeddingErrorCode } from "./lib/embeddings.ts";
import { LocalOnnxEmbeddingProvider } from "./lib/local-onnx-embedding.ts";
import { buildServer } from "./server.ts";

export { type ApiConfig, loadApiConfig } from "./config.ts";
export { type BuildServerOptions, buildServer } from "./server.ts";

/**
 * Carrega o motor local de embeddings, se configurado. Artefato ausente, alterado ou
 * inválido não derruba a API: registra só o código e segue com a busca textual.
 */
async function loadEmbeddingProvider(config: ApiConfig): Promise<EmbeddingProvider | null> {
  if (!config.embeddingModelDir) return null;
  try {
    return await LocalOnnxEmbeddingProvider.load(config.embeddingModelDir);
  } catch (err) {
    createSafeLogger().error("embedding.provider.unavailable", {
      errorCode: embeddingErrorCode(err),
    });
    return null;
  }
}

const isMainModule =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/src/index.ts") || process.argv[1].endsWith("\\src\\index.ts"));

if (isMainModule) {
  const config = loadApiConfig(process.env);
  const db = createDatabaseClient(config.databaseUrl);
  const embeddingProvider = await loadEmbeddingProvider(config);
  const app = buildServer({ prisma: db.prisma, config, embeddingProvider });

  const shutdown = async () => {
    await app.close();
    await embeddingProvider?.close?.();
    await db.disconnect();
    process.exit(0);
  };

  process.on("SIGINT", () => {
    void shutdown();
  });
  process.on("SIGTERM", () => {
    void shutdown();
  });

  await app.listen({ host: config.host, port: config.port });
  // Preenchimento inicial em segundo plano: retoma o pendente sem bloquear requisições.
  app.embeddingIndexer?.schedule();
}
