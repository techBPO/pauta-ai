import { randomUUID } from "node:crypto";
import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceRowLock,
  acquireWorkspaceShareLock,
  isCurrentAutomationRun,
  latestSummaryOrder,
  type Prisma,
  type PrismaClient,
  parseWebhookUrl,
  readWebhookConfig,
  sealWebhookConfig,
  type TransactionClient,
  type WebhookConfig,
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
  webhook: z
    .strictObject({
      url: z.string().transform((value, ctx) => {
        const url = parseWebhookUrl(value);
        if (url) return url.href;
        ctx.addIssue({ code: "custom", message: "Destino HTTPS inválido." });
        return z.NEVER;
      }),
      signingSecret: z
        .string()
        .max(256)
        .refine((value) => Buffer.byteLength(value) >= 32),
    })
    .nullable()
    .optional(),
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
  webhookOrigin: true,
} satisfies Prisma.AutomationRuleSelect;

const runSelect = {
  id: true,
  createdAt: true,
  approvedAt: true,
  ruleId: true,
  ruleRevision: true,
  action: true,
  itemKey: true,
  webhookOrigin: true,
  deliveryStatus: true,
  deliveryAttempts: true,
  deliveryCode: true,
  deliveryHttpStatus: true,
  deliveryEndedAt: true,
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
    webhookOrigin: run.webhookOrigin,
    delivery: run.deliveryStatus
      ? {
          status: run.deliveryStatus,
          attempts: run.deliveryAttempts,
          code: run.deliveryCode,
          httpStatus: run.deliveryHttpStatus,
          endedAt: run.deliveryEndedAt?.toISOString() ?? null,
        }
      : null,
    status: isCurrentAutomationRun(run)
      ? run.approvedAt
        ? "approved"
        : "pending_approval"
      : "superseded",
  } as const;
}

function encryptedDestination(key: Buffer, id: string, config: WebhookConfig) {
  return {
    webhookOrigin: new URL(config.url).origin,
    webhookConfigBox: sealWebhookConfig(key, id, config),
  };
}

function sameWebhook(key: Buffer, id: string, box: string | null, config: WebhookConfig) {
  if (!box) return false;
  try {
    const existing = readWebhookConfig(key, id, box);
    return existing.url === config.url && existing.signingSecret === config.signingSecret;
  } catch {
    return false;
  }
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
const webhookUnavailable = createApiError(
  "webhook_unavailable",
  "A configuração de webhooks está indisponível.",
);

export function registerAutomationRoutes(
  app: FastifyInstance,
  {
    prisma,
    requireAuth,
    webhookKey,
  }: {
    prisma: PrismaClient;
    requireAuth: ReturnType<typeof createRequireAuth>;
    webhookKey?: Buffer;
  },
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
    const { workspaceId, webhook, ...data } = parsed.data;
    if (webhook && data.action !== "webhook") return reply.code(400).send(invalidInput);

    const outcome = await prisma.$transaction(async (tx) => {
      if (!(await acquireWorkspaceRowLock(tx, workspaceId))) return { error: 404 } as const;
      const role = await workspaceRole(tx, auth.userId, workspaceId);
      if (!role) return { error: 404 } as const;
      if (role !== "owner" && role !== "admin") return { error: 403 } as const;
      if (webhook && !webhookKey) return { error: 503 } as const;
      const id = randomUUID();
      const destination =
        webhook && webhookKey ? encryptedDestination(webhookKey, id, webhook) : {};
      const effectiveAt = await currentDatabaseTime(tx);
      const rule = await tx.automationRule.create({
        data: { id, workspaceId, ...data, ...destination, effectiveAt },
        select: ruleSelect,
      });
      return { rule };
    });
    if (outcome.error === 404) return reply.code(404).send(missingWorkspace);
    if (outcome.error === 403) return reply.code(403).send(forbiddenRule);
    if (outcome.error === 503) return reply.code(503).send(webhookUnavailable);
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
    const { baseRevision, webhook, ...data } = parsed.data;
    if (webhook && data.action !== "webhook") return reply.code(400).send(invalidInput);

    const outcome = await prisma.$transaction(async (tx) => {
      if (!(await acquireWorkspaceRowLock(tx, workspaceId))) return { error: 404 } as const;
      const role = await workspaceRole(tx, auth.userId, workspaceId);
      if (!role) return { error: 404 } as const;
      if (role !== "owner" && role !== "admin") return { error: 403 } as const;
      const stored = await tx.automationRule.findUnique({
        where: { id, workspaceId },
        select: { ...ruleSelect, webhookConfigBox: true },
      });
      if (!stored) return { error: 404 } as const;
      if (webhook && !webhookKey) return { error: 503 } as const;
      const { webhookConfigBox, ...current } = stored;
      const clearDestination = webhook === null || data.action !== "webhook";
      const sameDestination =
        webhook && webhookKey
          ? sameWebhook(webhookKey, id, webhookConfigBox, webhook)
          : !clearDestination || webhookConfigBox === null;
      const verdict = evaluateOptimisticRevision({
        baseRevision,
        currentRevision: current.revision,
        samePayload:
          current.name === data.name &&
          current.action === data.action &&
          current.meetingType === data.meetingType &&
          current.requiresDecision === data.requiresDecision &&
          current.requiresActionItem === data.requiresActionItem &&
          current.enabled === data.enabled &&
          sameDestination,
      });
      if (verdict === "conflict") return { error: 409 } as const;
      if (verdict === "noop") return { rule: current };
      const destination =
        webhook && webhookKey && !sameDestination
          ? encryptedDestination(webhookKey, id, webhook)
          : clearDestination
            ? { webhookOrigin: null, webhookConfigBox: null }
            : {};
      const effectiveAt = await currentDatabaseTime(tx);
      const rule = await tx.automationRule.update({
        where: { id },
        data: { ...data, ...destination, revision: { increment: 1 }, effectiveAt },
        select: ruleSelect,
      });
      return { rule };
    });
    if (outcome.error === 404) return reply.code(404).send(missingRule);
    if (outcome.error === 403) return reply.code(403).send(forbiddenRule);
    if (outcome.error === 409) return reply.code(409).send(staleRule);
    if (outcome.error === 503) return reply.code(503).send(webhookUnavailable);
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
      if (run.webhookOrigin && !webhookKey) return { error: 503 } as const;
      const approvedAt = new Date();
      const delivery =
        run.webhookOrigin && run.action === "webhook"
          ? {
              deliveryStatus: "queued" as const,
              deliveryNextAt: approvedAt,
              deliveryReadyAt: approvedAt,
            }
          : {};

      const approved = await tx.automationRun.update({
        where: { id },
        data: { approvedAt, approvedById: auth.userId, ...delivery },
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
    if (outcome.error === 503) return reply.code(503).send(webhookUnavailable);
    return outcome;
  });
}
