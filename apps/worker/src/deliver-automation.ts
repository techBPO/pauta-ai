import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceShareLock,
  isCurrentAutomationRun,
  latestSummaryOrder,
  type Prisma,
  type PrismaClient,
} from "@pauta/database";

type Action = "webhook" | "clickup";
const MAX_PREPARATION_ATTEMPTS = 3;

export interface DeliveryResult {
  status: "delivered" | "rejected" | "uncertain" | "cancelled";
  code?: string;
  httpStatus?: number;
  externalTaskId?: string;
}

interface DeliveryInput {
  runId: string;
  meetingId: string;
  summaryVersionId: string;
  summaryRevision: number;
  actionItemTitle: string | null;
}

export type DeliveryPreparation =
  | { kind: "ready"; send(input: DeliveryInput): Promise<DeliveryResult> }
  | { kind: "retry"; code: string; httpStatus?: number; retryAfterMs?: number }
  | { kind: "rejected"; code: string; httpStatus?: number };

function preparationFailure(
  prepared: Exclude<DeliveryPreparation, { kind: "ready" }>,
  attempts: number,
): Prisma.AutomationRunUpdateManyMutationInput {
  if (prepared.kind === "retry" && attempts < MAX_PREPARATION_ATTEMPTS) {
    const delay = Math.max(1_000 * 2 ** (attempts - 1), prepared.retryAfterMs ?? 0);
    const retryAt = new Date(Date.now() + delay);
    return {
      deliveryStatus: "queued",
      deliveryNextAt: retryAt,
      deliveryReadyAt: retryAt,
      deliveryStartedAt: null,
    };
  }
  return {
    deliveryStatus: "rejected",
    deliveryCode: prepared.code,
    deliveryHttpStatus: prepared.httpStatus,
    deliveryEndedAt: new Date(),
  };
}

export async function deliverAutomation(
  prisma: PrismaClient,
  runId: string,
  action: Action,
  prepare: (destination: {
    ruleId: string;
    box: string;
    clickupWorkspaceId: string | null;
    clickupListId: string | null;
    clickupAssigneeId: string | null;
  }) => Promise<DeliveryPreparation>,
): Promise<void> {
  // A tentativa fica registrada antes de qualquer efeito externo. Um reinício que
  // encontrar "sending" jamais reenvia a solicitação.
  const claimed = await prisma.automationRun.updateMany({
    where: {
      id: runId,
      action,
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
      clickupWorkspaceId: true,
      clickupListId: true,
      clickupAssigneeId: true,
      deliveryAttempts: true,
      rule: {
        select: { webhookConfigBox: true, clickupConfigBox: true, revision: true, enabled: true },
      },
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
  const box =
    action === "webhook" ? reference.rule.webhookConfigBox : reference.rule.clickupConfigBox;
  if (!box || !reference.rule.enabled || reference.rule.revision !== reference.ruleRevision) {
    await finish({
      deliveryStatus: "cancelled",
      deliveryCode: "approval_invalidated",
      deliveryEndedAt: new Date(),
    });
    return;
  }
  const destination = { ...reference, box };
  // A preparação do webhook resolve apenas DNS. O ClickUp faz requisições
  // autenticadas, então sua preparação aguarda a checagem serializada abaixo.
  const prepared = action === "webhook" ? await prepare(destination) : null;
  if (prepared && prepared.kind !== "ready") {
    await finish(preparationFailure(prepared, reference.deliveryAttempts));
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
          clickupWorkspaceId: true,
          clickupListId: true,
          clickupAssigneeId: true,
          itemKey: true,
          ruleRevision: true,
          rule: {
            select: {
              enabled: true,
              revision: true,
              workspaceId: true,
              webhookConfigBox: true,
              clickupConfigBox: true,
            },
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
      const destinationCurrent =
        action === "webhook"
          ? run.rule.webhookConfigBox === box && run.webhookOrigin === reference.webhookOrigin
          : run.rule.clickupConfigBox === box &&
            run.clickupWorkspaceId === reference.clickupWorkspaceId &&
            run.clickupListId === reference.clickupListId &&
            run.clickupAssigneeId === reference.clickupAssigneeId;
      const allowed =
        run.approvedAt &&
        membership &&
        membership.role !== "viewer" &&
        run.approvedById === summary.meeting.ownerId &&
        destinationCurrent &&
        isCurrentAutomationRun(run);

      let result: DeliveryResult = {
        status: "cancelled",
        code: "approval_invalidated",
      };
      if (allowed) {
        const attempt = prepared ?? (await prepare(destination));
        if (attempt.kind !== "ready") {
          await tx.automationRun.update({
            where: { id: runId },
            data: preparationFailure(attempt, reference.deliveryAttempts),
          });
          return;
        }
        const item =
          action === "clickup"
            ? await tx.actionItem.findFirst({
                where: {
                  id: run.itemKey,
                  summaryVersionId: summary.id,
                  meetingId,
                  status: "confirmed",
                },
                select: { title: true },
              })
            : null;
        try {
          result = await attempt.send({
            runId,
            meetingId,
            summaryVersionId: summary.id,
            summaryRevision: run.event.summaryRevision,
            actionItemTitle: item?.title ?? null,
          });
        } catch {
          result = { status: "uncertain", code: "response_unavailable" };
        }
      }
      await tx.automationRun.update({
        where: { id: runId },
        data: {
          deliveryStatus: result.status,
          deliveryCode: result.code ?? null,
          deliveryHttpStatus: result.httpStatus ?? null,
          externalTaskId: result.externalTaskId ?? null,
          deliveryEndedAt: new Date(),
        },
      });
    },
    { timeout: 12_000 },
  );
}
