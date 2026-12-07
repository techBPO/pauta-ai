import { createDatabaseClient } from "@pauta/database";
import { loadApiConfig } from "./config.ts";
import { buildServer } from "./server.ts";

export { type ApiConfig, loadApiConfig } from "./config.ts";
export { type BuildServerOptions, buildServer } from "./server.ts";

const isMainModule =
  typeof process.argv[1] === "string" &&
  (process.argv[1].endsWith("/src/index.ts") || process.argv[1].endsWith("\\src\\index.ts"));

if (isMainModule) {
  const config = loadApiConfig(process.env);
  const db = createDatabaseClient(config.databaseUrl);
  const app = buildServer({ prisma: db.prisma, config });

  const shutdown = async () => {
    await app.close();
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
}
