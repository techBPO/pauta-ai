import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceShareLock,
  latestSummaryOrder,
  type Prisma,
  type PrismaClient,
} from "@pauta/database";

export async function processAutomationEvent(prisma: PrismaClient, eventId: string): Promise<void> {
  await prisma.$transaction(async (tx) => {
    const reference = await tx.automationOutboxEvent.findUnique({
      where: { id: eventId, processedAt: null },
      select: {
        summaryVersion: { select: { meeting: { select: { id: true, workspaceId: true } } } },
      },
    });
    if (!reference) return;

    const { id: meetingId, workspaceId } = reference.summaryVersion.meeting;
    if (!(await acquireWorkspaceShareLock(tx, workspaceId))) return;
    await acquireMeetingAdvisoryLock(tx, meetingId);
    const event = await tx.automationOutboxEvent.findUnique({
      where: { id: eventId, processedAt: null },
      select: {
        createdAt: true,
        summaryRevision: true,
        summaryVersion: {
          select: {
            id: true,
            revision: true,
            meeting: {
              select: {
                type: true,
                summaryVersions: { orderBy: latestSummaryOrder, take: 1, select: { id: true } },
              },
            },
            actionItems: { where: { status: "confirmed" }, select: { id: true } },
            decisions: { where: { status: "confirmed" }, take: 1, select: { id: true } },
          },
        },
      },
    });
    if (!event) return;

    const summary = event.summaryVersion;
    if (
      summary.revision === event.summaryRevision &&
      summary.meeting.summaryVersions[0]?.id === summary.id
    ) {
      const rules = await tx.automationRule.findMany({
        where: {
          workspaceId,
          enabled: true,
          effectiveAt: { lte: event.createdAt },
          OR: [{ meetingType: null }, { meetingType: summary.meeting.type }],
          ...(summary.decisions.length === 0 && { requiresDecision: false }),
          ...(summary.actionItems.length === 0 && { requiresActionItem: false }),
        },
        select: {
          id: true,
          revision: true,
          action: true,
          webhookOrigin: true,
          clickupWorkspaceId: true,
          clickupListId: true,
        },
      });

      const runs: Prisma.AutomationRunCreateManyInput[] = rules.flatMap((rule) => {
        const keys = rule.action === "clickup" ? summary.actionItems.map((item) => item.id) : [""];
        return keys.map((itemKey) => ({
          eventId,
          ruleId: rule.id,
          ruleRevision: rule.revision,
          action: rule.action,
          itemKey,
          webhookOrigin: rule.webhookOrigin,
          clickupWorkspaceId: rule.clickupWorkspaceId,
          clickupListId: rule.clickupListId,
        }));
      });
      if (runs.length > 0) {
        await tx.automationRun.createMany({ data: runs, skipDuplicates: true });
      }
    }
    await tx.automationOutboxEvent.update({
      where: { id: eventId },
      data: { processedAt: new Date() },
    });
  });
}
