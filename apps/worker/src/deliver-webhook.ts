import { createHmac } from "node:crypto";
import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceShareLock,
  isCurrentAutomationRun,
  latestSummaryOrder,
  type Prisma,
  type PrismaClient,
  readWebhookConfig,
} from "@pauta/database";
import { type PreparedWebhook, prepareWebhook } from "./webhook-transport.ts";

const MAX_DNS_ATTEMPTS = 3;

export async function deliverWebhook(
  prisma: PrismaClient,
  runId: string,
  key: Buffer,
  prepare: (url: string) => Promise<PreparedWebhook> = prepareWebhook,
): Promise<void> {
  // A tentativa fica registrada antes de qualquer efeito externo. Um reinício que
  // encontrar "sending" jamais reenvia a solicitação.
  const claimed = await prisma.automationRun.updateMany({
    where: {
      id: runId,
      action: "webhook",
      deliveryStatus: "queued",
      deliveryReadyAt: { lte: new Date() },
    },
    data: {
      deliveryStatus: "sending",
      deliveryStartedAt: new Date(),
      deliveryAttempts: { increment: 1 },
    },
  });
  if (!claimed.count) return;

  const finish = (data: Prisma.AutomationRunUpdateManyMutationInput) =>
    prisma.automationRun.updateMany({ where: { id: runId, deliveryStatus: "sending" }, data });
  const reference = await prisma.automationRun.findUnique({
    where: { id: runId },
    select: {
      webhookOrigin: true,
      deliveryAttempts: true,
      rule: { select: { webhookConfigBox: true, revision: true, enabled: true } },
      event: {
        select: {
          summaryVersion: {
            select: { meetingId: true, meeting: { select: { workspaceId: true } } },
          },
        },
      },
      ruleId: true,
      ruleRevision: true,
    },
  });
  if (!reference) return;
  const box = reference.rule.webhookConfigBox;
  if (!box || !reference.rule.enabled || reference.rule.revision !== reference.ruleRevision) {
    await finish({
      deliveryStatus: "cancelled",
      deliveryCode: "approval_invalidated",
      deliveryEndedAt: new Date(),
    });
    return;
  }
  let config: ReturnType<typeof readWebhookConfig>;
  try {
    config = readWebhookConfig(key, reference.ruleId, box);
  } catch {
    await finish({
      deliveryStatus: "rejected",
      deliveryCode: "destination_unreadable",
      deliveryEndedAt: new Date(),
    });
    return;
  }
  const prepared = await prepare(config.url);
  if (prepared.kind === "retry" && reference.deliveryAttempts < MAX_DNS_ATTEMPTS) {
    const retryAt = new Date(Date.now() + 1_000 * 2 ** (reference.deliveryAttempts - 1));
    await finish({
      deliveryStatus: "queued",
      deliveryNextAt: retryAt,
      deliveryReadyAt: retryAt,
      deliveryStartedAt: null,
    });
    return;
  }
  if (prepared.kind !== "ready") {
    await finish({
      deliveryStatus: "rejected",
      deliveryCode: prepared.reason,
      deliveryEndedAt: new Date(),
    });
    return;
  }

  const {
    meetingId,
    meeting: { workspaceId },
  } = reference.event.summaryVersion;
  await prisma.$transaction(
    async (tx) => {
      // Serializa a última checagem e o envio com alterações de acesso, regra e resumo.
      if (!(await acquireWorkspaceShareLock(tx, workspaceId))) return;
      await acquireMeetingAdvisoryLock(tx, meetingId);
      await tx.$queryRaw`SELECT "id" FROM "automation_runs" WHERE "id" = ${runId}::uuid FOR UPDATE`;
      const run = await tx.automationRun.findUnique({
        where: { id: runId, deliveryStatus: "sending" },
        select: {
          approvedAt: true,
          approvedById: true,
          webhookOrigin: true,
          ruleRevision: true,
          rule: {
            select: { enabled: true, revision: true, workspaceId: true, webhookConfigBox: true },
          },
          event: {
            select: {
              summaryRevision: true,
              summaryVersion: {
                select: {
                  id: true,
                  revision: true,
                  meeting: {
                    select: {
                      workspaceId: true,
                      ownerId: true,
                      summaryVersions: {
                        orderBy: latestSummaryOrder,
                        take: 1,
                        select: { id: true },
                      },
                    },
                  },
                },
              },
            },
          },
        },
      });
      if (!run) return;
      const membership =
        run.approvedById &&
        (await tx.membership.findUnique({
          where: { workspaceId_userId: { workspaceId, userId: run.approvedById } },
          select: { role: true },
        }));
      const summary = run.event.summaryVersion;
      const allowed =
        run.approvedAt &&
        membership &&
        membership.role !== "viewer" &&
        run.approvedById === summary.meeting.ownerId &&
        run.rule.webhookConfigBox === box &&
        run.webhookOrigin === reference.webhookOrigin &&
        isCurrentAutomationRun(run);

      let result: Prisma.AutomationRunUpdateInput = {
        deliveryStatus: "cancelled",
        deliveryCode: "approval_invalidated",
      };
      if (allowed) {
        const body = JSON.stringify({
          id: runId,
          type: "meeting.processed",
          meetingId,
          summaryVersionId: summary.id,
          summaryRevision: run.event.summaryRevision,
        });
        const timestamp = Math.floor(Date.now() / 1_000).toString();
        const signature = createHmac("sha256", config.signingSecret)
          .update(`${timestamp}.${runId}.${body}`)
          .digest("hex");
        try {
          const status = await prepared.send(body, {
            "x-pauta-timestamp": timestamp,
            "x-pauta-delivery-id": runId,
            "x-pauta-signature": `sha256=${signature}`,
          });
          result = {
            deliveryStatus:
              status >= 200 && status < 300
                ? "delivered"
                : status >= 500 || status === 408
                  ? "uncertain"
                  : "rejected",
            deliveryHttpStatus: status,
          };
        } catch {
          result = { deliveryStatus: "uncertain", deliveryCode: "response_unavailable" };
        }
      }
      await tx.automationRun.update({
        where: { id: runId },
        data: { ...result, deliveryEndedAt: new Date() },
      });
    },
    { timeout: 12_000 },
  );
}
