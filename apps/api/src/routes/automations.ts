import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceRowLock,
  acquireWorkspaceShareLock,
  latestSummaryOrder,
  type Prisma,
  type PrismaClient,
  type TransactionClient,
} from "@pauta/database";
import { createApiError, MEETING_TYPES, type WorkspaceRole } from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { meetingReadScope } from "../lib/meeting-read-scope.ts";
import { evaluateOptimisticRevision, PG_INT_MAX } from "../lib/meetings-sync.ts";
import { type createRequireAuth, isValidUuid } from "../plugins/auth.ts";

const workspaceSchema = z.object({ workspaceId: z.uuid() });
const listSchema = workspaceSchema.extend({
  cursor: z.uuid().optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});
const ruleSchema = z.strictObject({
  name: z.string().trim().min(1).max(100),
  action: z.enum(["clickup", "webhook"]),
  meetingType: z.enum(MEETING_TYPES).nullable().default(null),
  requiresDecision: z.boolean().default(false),
  requiresActionItem: z.boolean().default(false),
  enabled: z.boolean().default(true),
});
const createRuleSchema = ruleSchema.extend({ workspaceId: z.uuid() });
const updateRuleSchema = ruleSchema.extend({
  baseRevision: z.number().int().min(1).max(PG_INT_MAX),
});

const ruleSelect = {
  id: true,
  workspaceId: true,
  name: true,
  action: true,
  meetingType: true,
  requiresDecision: true,
  requiresActionItem: true,
  enabled: true,
  revision: true,
} satisfies Prisma.AutomationRuleSelect;

const runSelect = {
  id: true,
  createdAt: true,
  approvedAt: true,
  ruleId: true,
  ruleRevision: true,
  action: true,
  itemKey: true,
  rule: { select: { workspaceId: true, enabled: true, revision: true } },
  event: {
    select: {
      summaryRevision: true,
      summaryVersion: {
        select: {
          id: true,
          revision: true,
          meeting: {
            select: {
              id: true,
              ownerId: true,
              workspaceId: true,
              summaryVersions: { orderBy: latestSummaryOrder, take: 1, select: { id: true } },
            },
          },
        },
      },
    },
  },
} satisfies Prisma.AutomationRunSelect;

type Run = Prisma.AutomationRunGetPayload<{ select: typeof runSelect }>;

function serializeRun(run: Run) {
  const { summaryVersion, summaryRevision } = run.event;
  const isCurrent =
    run.rule.enabled &&
    run.rule.revision === run.ruleRevision &&
    run.rule.workspaceId === summaryVersion.meeting.workspaceId &&
    summaryVersion.revision === summaryRevision &&
    summaryVersion.meeting.summaryVersions[0]?.id === summaryVersion.id;

  return {
    id: run.id,
    meetingId: summaryVersion.meeting.id,
    summaryVersionId: summaryVersion.id,
    summaryRevision,
    ruleId: run.ruleId,
    ruleRevision: run.ruleRevision,
    action: run.action,
    actionItemId: run.itemKey || null,
    createdAt: run.createdAt.toISOString(),
    approvedAt: run.approvedAt?.toISOString() ?? null,
    status: isCurrent ? (run.approvedAt ? "approved" : "pending_approval") : "superseded",
  } as const;
}

function paginate<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return { items, nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null };
}

async function workspaceRole(
  db: TransactionClient,
  userId: string,
  workspaceId: string,
): Promise<WorkspaceRole | null> {
  const membership = await db.membership.findUnique({
    where: { workspaceId_userId: { workspaceId, userId } },
    select: { role: true },
  });
  return membership?.role ?? null;
}

async function currentDatabaseTime(tx: TransactionClient): Promise<Date> {
  const [{ time }] = await tx.$queryRaw<[{ time: Date }]>`SELECT clock_timestamp() AS time`;
  return time;
}

const missingWorkspace = createApiError("not_found", "Workspace não encontrado.");
const missingRule = createApiError("not_found", "Regra não encontrada.");
const missingRun = createApiError("not_found", "Execução não encontrada.");
const forbiddenRule = createApiError("forbidden", "Sem permissão para gerenciar regras.");
const invalidInput = createApiError("validation_error", "Dados de automação inválidos.");
const staleRule = createApiError("stale_revision", "A regra foi alterada.");
const staleRun = createApiError("stale_revision", "Esta execução foi substituída.");

export function registerAutomationRoutes(
  app: FastifyInstance,
  {
    prisma,
    requireAuth,
  }: { prisma: PrismaClient; requireAuth: ReturnType<typeof createRequireAuth> },
) {
  app.get("/v1/automations", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(invalidInput);
    const { workspaceId, cursor, limit } = parsed.data;
    const role = await workspaceRole(prisma, auth.userId, workspaceId);
    if (!role) return reply.code(404).send(missingWorkspace);
    if (role !== "owner" && role !== "admin") return reply.code(403).send(forbiddenRule);

    const rows = await prisma.automationRule.findMany({
      where: {
        workspaceId,
        id: cursor ? { gt: cursor } : undefined,
        workspace: {
          memberships: { some: { userId: auth.userId, role: { in: ["owner", "admin"] } } },
        },
      },
      orderBy: { id: "asc" },
      take: limit + 1,
      select: ruleSelect,
    });
    return paginate(rows, limit);
  });

  app.post("/v1/automations", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const parsed = createRuleSchema.safeParse(req.body);
    if (!parsed.success) return reply.code(400).send(invalidInput);
    const { workspaceId } = parsed.data;

    const outcome = await prisma.$transaction(async (tx) => {
      if (!(await acquireWorkspaceRowLock(tx, workspaceId))) return { error: 404 } as const;
      const role = await workspaceRole(tx, auth.userId, workspaceId);
      if (!role) return { error: 404 } as const;
      if (role !== "owner" && role !== "admin") return { error: 403 } as const;
      const effectiveAt = await currentDatabaseTime(tx);
      const rule = await tx.automationRule.create({
        data: { ...parsed.data, effectiveAt },
        select: ruleSelect,
      });
      return { rule };
    });
    if (outcome.error === 404) return reply.code(404).send(missingWorkspace);
    if (outcome.error === 403) return reply.code(403).send(forbiddenRule);
    return reply.code(201).send(outcome);
  });

  app.put("/v1/automations/:id", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    const scope = workspaceSchema.safeParse(req.query);
    const parsed = updateRuleSchema.safeParse(req.body);
    if (!scope.success || !parsed.success) return reply.code(400).send(invalidInput);
    if (!isValidUuid(id)) return reply.code(404).send(missingRule);
    const { workspaceId } = scope.data;
    const { baseRevision, ...data } = parsed.data;

    const outcome = await prisma.$transaction(async (tx) => {
      if (!(await acquireWorkspaceRowLock(tx, workspaceId))) return { error: 404 } as const;
      const role = await workspaceRole(tx, auth.userId, workspaceId);
      if (!role) return { error: 404 } as const;
      if (role !== "owner" && role !== "admin") return { error: 403 } as const;
      const current = await tx.automationRule.findUnique({
        where: { id, workspaceId },
        select: ruleSelect,
      });
      if (!current) return { error: 404 } as const;
      const verdict = evaluateOptimisticRevision({
        baseRevision,
        currentRevision: current.revision,
        samePayload:
          current.name === data.name &&
          current.action === data.action &&
          current.meetingType === data.meetingType &&
          current.requiresDecision === data.requiresDecision &&
          current.requiresActionItem === data.requiresActionItem &&
          current.enabled === data.enabled,
      });
      if (verdict === "conflict") return { error: 409 } as const;
      if (verdict === "noop") return { rule: current };
      const effectiveAt = await currentDatabaseTime(tx);
      const rule = await tx.automationRule.update({
        where: { id },
        data: { ...data, revision: { increment: 1 }, effectiveAt },
        select: ruleSelect,
      });
      return { rule };
    });
    if (outcome.error === 404) return reply.code(404).send(missingRule);
    if (outcome.error === 403) return reply.code(403).send(forbiddenRule);
    if (outcome.error === 409) return reply.code(409).send(staleRule);
    return outcome;
  });

  app.get("/v1/automation-runs", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const parsed = listSchema.safeParse(req.query);
    if (!parsed.success) return reply.code(400).send(invalidInput);
    const { workspaceId, cursor, limit } = parsed.data;
    if (!(await workspaceRole(prisma, auth.userId, workspaceId)))
      return reply.code(404).send(missingWorkspace);

    const rows = await prisma.automationRun.findMany({
      where: {
        id: cursor ? { gt: cursor } : undefined,
        rule: { workspaceId },
        event: { summaryVersion: { meeting: meetingReadScope(auth.userId, workspaceId) } },
      },
      orderBy: { id: "asc" },
      take: limit + 1,
      select: runSelect,
    });
    const { items, nextCursor } = paginate(rows, limit);
    return { items: items.map(serializeRun), nextCursor };
  });

  app.post("/v1/automation-runs/:id/approve", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;
    const { id } = req.params as { id: string };
    if (!isValidUuid(id)) return reply.code(404).send(missingRun);
    const scope = { id, event: { summaryVersion: { meeting: meetingReadScope(auth.userId) } } };

    const outcome = await prisma.$transaction(async (tx) => {
      const reference = await tx.automationRun.findUnique({
        where: scope,
        select: {
          event: {
            select: {
              summaryVersion: {
                select: { meetingId: true, meeting: { select: { workspaceId: true } } },
              },
            },
          },
        },
      });
      if (!reference) return { error: 404 } as const;
      const {
        meetingId,
        meeting: { workspaceId },
      } = reference.event.summaryVersion;
      if (!(await acquireWorkspaceShareLock(tx, workspaceId))) return { error: 404 } as const;
      await acquireMeetingAdvisoryLock(tx, meetingId);

      const run = await tx.automationRun.findUnique({ where: scope, select: runSelect });
      const role = await workspaceRole(tx, auth.userId, workspaceId);
      if (!run || !role) return { error: 404 } as const;
      if (role === "viewer" || run.event.summaryVersion.meeting.ownerId !== auth.userId) {
        return { error: 403 } as const;
      }
      const current = serializeRun(run);
      if (current.status === "superseded") return { error: 409 } as const;
      if (current.status === "approved") return { run: current };

      const approved = await tx.automationRun.update({
        where: { id },
        data: { approvedAt: new Date(), approvedById: auth.userId },
        select: runSelect,
      });
      return { run: serializeRun(approved) };
    });
    if (outcome.error === 404) return reply.code(404).send(missingRun);
    if (outcome.error === 403) {
      return reply
        .code(403)
        .send(createApiError("forbidden", "Só o autor da reunião pode aprovar a execução."));
    }
    if (outcome.error === 409) return reply.code(409).send(staleRun);
    return outcome;
  });
}
