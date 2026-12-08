import { createDatabaseClient, readClickupKey, readWebhookKey } from "@pauta/database";
import { createSafeLogger } from "@pauta/shared";
import { startAutomationWorker } from "./worker.ts";

const logger = createSafeLogger();
const databaseUrl = process.env.DATABASE_URL?.trim();
const redisUrl = process.env.PAUTA_REDIS_URL?.trim();
if (!databaseUrl || !redisUrl) {
  logger.error("automation.worker.config_missing");
  process.exitCode = 1;
} else {
  const db = createDatabaseClient(databaseUrl);
  try {
    const webhookKey = readWebhookKey(process.env.PAUTA_WEBHOOK_KEY);
    const clickupKey = readClickupKey(process.env.PAUTA_CLICKUP_KEY);
    const worker = startAutomationWorker({
      prisma: db.prisma,
      redisUrl,
      logger,
      webhookKey,
      clickupKey,
    });
    async function shutdown() {
      try {
        await worker.close();
      } finally {
        await db.disconnect();
      }
    }
    let closing: Promise<void> | undefined;
    function stop() {
      if (closing) return;
      closing = shutdown().catch(() => {
        logger.error("automation.worker.shutdown_failed");
        process.exitCode = 1;
      });
    }
    process.on("SIGINT", stop);
    process.on("SIGTERM", stop);
  } catch {
    await db.disconnect();
    logger.error("automation.worker.start_failed");
    process.exitCode = 1;
  }
}
