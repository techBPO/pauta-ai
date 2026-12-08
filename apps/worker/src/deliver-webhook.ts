import { createHmac } from "node:crypto";
import { type PrismaClient, readWebhookConfig } from "@pauta/database";
import { deliverAutomation } from "./deliver-automation.ts";
import { type PreparedWebhook, prepareWebhook } from "./webhook-transport.ts";

export function deliverWebhook(
  prisma: PrismaClient,
  runId: string,
  key: Buffer,
  prepare: (url: string) => Promise<PreparedWebhook> = prepareWebhook,
): Promise<void> {
  return deliverAutomation(prisma, runId, "webhook", async ({ ruleId, box }) => {
    let config: ReturnType<typeof readWebhookConfig>;
    try {
      config = readWebhookConfig(key, ruleId, box);
    } catch {
      return { kind: "rejected", code: "destination_unreadable" };
    }
    const prepared = await prepare(config.url);
    if (prepared.kind !== "ready") {
      return { kind: prepared.kind === "retry" ? "retry" : "rejected", code: prepared.reason };
    }
    return {
      kind: "ready",
      async send({ meetingId, summaryVersionId, summaryRevision }) {
        const body = JSON.stringify({
          id: runId,
          type: "meeting.processed",
          meetingId,
          summaryVersionId,
          summaryRevision,
        });
        const timestamp = Math.floor(Date.now() / 1_000).toString();
        const signature = createHmac("sha256", config.signingSecret)
          .update(`${timestamp}.${runId}.${body}`)
          .digest("hex");
        const httpStatus = await prepared.send(body, {
          "x-pauta-timestamp": timestamp,
          "x-pauta-delivery-id": runId,
          "x-pauta-signature": `sha256=${signature}`,
        });
        const status =
          httpStatus >= 200 && httpStatus < 300
            ? "delivered"
            : httpStatus >= 500 || httpStatus === 408
              ? "uncertain"
              : "rejected";
        return { status, httpStatus };
      },
    };
  });
}
