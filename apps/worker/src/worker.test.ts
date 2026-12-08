import { once } from "node:events";
import { createServer } from "node:net";
import type { PrismaClient } from "@pauta/database";
import { createSafeLogger } from "@pauta/shared";
import fc from "fast-check";
import { expect, it } from "vitest";
import { startAutomationWorker } from "./worker.ts";

it("encerra workers enquanto o Redis ainda não completou a conexão", async () => {
  await fc.assert(
    fc.asyncProperty(fc.integer({ min: 1, max: 3 }), async (workerCount) => {
      const redis = createServer();
      redis.listen(0, "127.0.0.1");
      await once(redis, "listening");
      const address = redis.address();
      if (!address || typeof address === "string") throw new Error("Redis de teste sem porta.");
      await new Promise<void>((resolve, reject) =>
        redis.close((error) => (error ? reject(error) : resolve())),
      );
      let signalUnavailable: () => void = () => {};
      const unavailable = new Promise<void>((resolve) => {
        signalUnavailable = resolve;
      });
      const prisma = {
        automationOutboxEvent: {
          findMany: async () => [
            { id: "00000000-0000-0000-0000-000000000001", nextQueueAt: new Date(0) },
          ],
        },
      } as unknown as PrismaClient;
      const workers = Array.from({ length: workerCount }, () =>
        startAutomationWorker({
          prisma,
          redisUrl: `redis://127.0.0.1:${address.port}`,
          logger: createSafeLogger((line) => {
            if (JSON.parse(line).event === "automation.publisher.redis_failed") signalUnavailable();
          }),
        }),
      );
      let deadline: ReturnType<typeof setTimeout> | undefined;
      try {
        await unavailable;
        const settled = await Promise.race([
          Promise.all(workers.map((worker) => worker.close())).then(() => true),
          new Promise<boolean>((resolve) => {
            deadline = setTimeout(() => resolve(false), 1_500);
          }),
        ]);
        expect(settled).toBe(true);
      } finally {
        clearTimeout(deadline);
      }
    }),
    { numRuns: 5 },
  );
}, 20_000);
