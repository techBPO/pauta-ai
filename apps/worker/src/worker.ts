import type { PrismaClient } from "@pauta/database";
import { createSafeLogger, type SafeLogger } from "@pauta/shared";
import { Queue, UnrecoverableError, Worker } from "bullmq";
import { deliverClickup } from "./deliver-clickup.ts";
import { deliverWebhook } from "./deliver-webhook.ts";
import { processAutomationEvent } from "./process-event.ts";

export { deliverClickup } from "./deliver-clickup.ts";
export { deliverWebhook } from "./deliver-webhook.ts";
export { processAutomationEvent } from "./process-event.ts";

const QUEUE_NAME = "pauta-automation-events";
const BATCH_SIZE = 50;
const REPUBLISH_AFTER_MS = 5 * 60_000;
const EVENT_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
type AutomationJob = { eventId?: string; runId?: string };

function redisConnection(redisUrl: string) {
  try {
    const url = new URL(redisUrl);
    const tlsEnabled = url.protocol === "rediss:";
    const database = Number(url.pathname.slice(1));
    if (
      (!tlsEnabled && url.protocol !== "redis:") ||
      !url.hostname ||
      url.hash ||
      url.search ||
      !/^(?:\/\d*)?$/.test(url.pathname) ||
      !Number.isSafeInteger(database)
    ) {
      throw new Error();
    }
    return {
      host: url.hostname.replace(/^\[|\]$/g, ""),
      port: url.port ? Number(url.port) : 6379,
      db: database,
      username: decodeURIComponent(url.username) || undefined,
      password: decodeURIComponent(url.password) || undefined,
      ...(tlsEnabled && { tls: {} }),
    };
  } catch {
    throw new Error("PAUTA_REDIS_URL deve apontar para Redis.");
  }
}

export function startAutomationWorker(options: {
  prisma: PrismaClient;
  redisUrl: string;
  logger?: SafeLogger;
  pollIntervalMs?: number;
  queuePrefix?: string;
  webhookKey?: Buffer;
  prepareWebhook?: Parameters<typeof deliverWebhook>[3];
  clickupKey?: Buffer;
  clickupFetch?: typeof fetch;
}): { close(): Promise<void> } {
  const {
    prisma,
    logger = createSafeLogger(),
    pollIntervalMs = 1_000,
    queuePrefix,
    webhookKey,
    clickupKey,
  } = options;
  const deliveryActions: ("webhook" | "clickup")[] = [];
  if (webhookKey) deliveryActions.push("webhook");
  if (clickupKey) deliveryActions.push("clickup");
  const connection = redisConnection(options.redisUrl);
  const queue = new Queue<AutomationJob>(QUEUE_NAME, {
    prefix: queuePrefix,
    connection: { ...connection, maxRetriesPerRequest: 1, commandTimeout: 3_000 },
    defaultJobOptions: {
      attempts: 5,
      backoff: { type: "exponential", delay: 1_000 },
      removeOnComplete: true,
      removeOnFail: false,
    },
  });
  const worker = new Worker<AutomationJob>(
    QUEUE_NAME,
    async (job) => {
      if (
        (job.name === "webhook.delivery" || job.name === "clickup.delivery") &&
        typeof job.data?.runId === "string" &&
        EVENT_ID_PATTERN.test(job.data.runId)
      ) {
        try {
          if (job.name === "webhook.delivery" && webhookKey) {
            await deliverWebhook(prisma, job.data.runId, webhookKey, options.prepareWebhook);
          }
          if (job.name === "clickup.delivery" && clickupKey) {
            await deliverClickup(prisma, job.data.runId, clickupKey, options.clickupFetch);
          }
        } catch {
          throw new Error("automation_delivery_failed");
        }
        return;
      }
      if (
        job.name !== "meeting.processed" ||
        typeof job.data?.eventId !== "string" ||
        !EVENT_ID_PATTERN.test(job.data.eventId)
      ) {
        throw new UnrecoverableError("automation_event_invalid");
      }
      try {
        await processAutomationEvent(prisma, job.data.eventId);
      } catch {
        throw new Error("automation_event_processing_failed");
      }
    },
    {
      autorun: false,
      prefix: queuePrefix,
      connection: { ...connection, maxRetriesPerRequest: null },
    },
  );
  queue.on("error", () => logger.warn("automation.publisher.redis_failed"));
  worker.on("error", () => logger.warn("automation.worker.redis_failed"));
  worker.on("failed", () => logger.warn("automation.worker.attempt_failed"));

  let stopped = false;
  let timer: ReturnType<typeof setTimeout> | undefined;
  let currentPass: Promise<void>;
  let closing: Promise<void> | undefined;
  let publisherReady = false;

  void queue.waitUntilReady().then(
    () => {
      publisherReady = true;
    },
    () => {},
  );
  void worker
    .waitUntilReady()
    .then(() => {
      if (!stopped) return worker.run();
    })
    .catch(() => {
      if (!stopped) logger.warn("automation.worker.start_failed");
    });

  async function publishDue() {
    // A conexão inicial pode ficar pendente até o Redis voltar. O fechamento só drena
    // publicações iniciadas com uma conexão pronta.
    if (!publisherReady) return;
    const events = await prisma.automationOutboxEvent.findMany({
      where: { processedAt: null, nextQueueAt: { lte: new Date() } },
      orderBy: [{ nextQueueAt: "asc" }, { id: "asc" }],
      take: BATCH_SIZE,
      select: { id: true, nextQueueAt: true },
    });
    for (const event of events) {
      if (stopped) break;
      await queue.add("meeting.processed", { eventId: event.id }, { jobId: event.id });
      await prisma.automationOutboxEvent.updateMany({
        where: { id: event.id, processedAt: null, nextQueueAt: event.nextQueueAt },
        data: { nextQueueAt: new Date(Date.now() + REPUBLISH_AFTER_MS) },
      });
    }
    if (deliveryActions.length && !stopped) await publishDeliveries();
  }

  async function publishDeliveries() {
    const now = new Date();
    await prisma.automationRun.updateMany({
      where: {
        action: { in: deliveryActions },
        deliveryStatus: "sending",
        deliveryStartedAt: { lt: new Date(now.getTime() - 60_000) },
      },
      data: {
        deliveryStatus: "uncertain",
        deliveryCode: "sender_interrupted",
        deliveryEndedAt: now,
      },
    });
    const runs = await prisma.automationRun.findMany({
      where: {
        action: { in: deliveryActions },
        deliveryStatus: "queued",
        deliveryNextAt: { lte: now },
      },
      orderBy: [{ deliveryNextAt: "asc" }, { id: "asc" }],
      take: BATCH_SIZE,
      select: { id: true, action: true, deliveryNextAt: true },
    });
    for (const run of runs) {
      if (stopped) break;
      await queue.add(
        `${run.action}.delivery`,
        { runId: run.id },
        { jobId: `${run.action}-${run.id}` },
      );
      await prisma.automationRun.updateMany({
        where: { id: run.id, deliveryStatus: "queued", deliveryNextAt: run.deliveryNextAt },
        data: { deliveryNextAt: new Date(Date.now() + REPUBLISH_AFTER_MS) },
      });
    }
  }

  function tick() {
    currentPass = publishDue()
      .catch(() => {
        if (!stopped) logger.warn("automation.publisher.enqueue_failed");
      })
      .finally(() => {
        if (!stopped) timer = setTimeout(tick, pollIntervalMs);
      });
  }
  tick();

  return {
    close() {
      stopped = true;
      clearTimeout(timer);
      closing ??= Promise.allSettled([queue.close(), worker.close(), currentPass]).then(
        (results) => {
          if (results.some((result) => result.status === "rejected")) {
            throw new Error("automation_worker_shutdown_failed");
          }
        },
      );
      return closing;
    },
  };
}
