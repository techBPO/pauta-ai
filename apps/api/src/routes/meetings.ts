import { validateMeetingSummary } from "@pauta/ai-engine";
import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceShareLock,
  Prisma,
  type PrismaClient,
  type TransactionClient,
} from "@pauta/database";
import {
  authorizeMeetingDelete,
  authorizeMeetingRead,
  authorizeMeetingShare,
  authorizeMeetingWrite,
  authorizeWorkspaceCreateMeeting,
  createApiError,
  MEETING_STATUSES,
  MEETING_TYPES,
  MEETING_VISIBILITIES,
  type MeetingAuthzTarget,
  STT_PROVIDERS,
  type WorkspaceActor,
} from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { EmbeddingIndexer } from "../lib/embedding-indexer.ts";
import {
  decodeMeetingCursor,
  encodeMeetingCursor,
  evaluateOptimisticRevision,
  evaluateTombstoneAccess,
  isCoherentMeetingStatus,
  PG_INT_MAX,
  validateSegmentBatch,
} from "../lib/meetings-sync.ts";
import { type createRequireAuth, isValidUuid } from "../plugins/auth.ts";

const MEETING_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;

const listMeetingsQuerySchema = z.object({
  workspaceId: z.string().uuid(),
  cursor: z.string().max(512).optional(),
  limit: z.coerce.number().int().min(1).max(50).default(20),
});

const upsertMeetingBodySchema = z.object({
  workspaceId: z.string().uuid(),
  title: z.string().trim().min(1).max(200),
  type: z.enum(MEETING_TYPES).default("general"),
  visibility: z.enum(MEETING_VISIBILITIES).optional(),
  sttProvider: z.enum(STT_PROVIDERS).default("local_whisper"),
  status: z.enum(MEETING_STATUSES),
  failedStage: z
    .enum(["capture", "transcription", "finalization", "persistence", "ai_processing"])
    .nullable()
    .default(null),
  startedAt: z.string().datetime(),
  endedAt: z.string().datetime().nullable().default(null),
  durationMs: z.number().int().min(0).max(PG_INT_MAX).default(0),
  billableDurationMs: z.number().int().min(0).max(PG_INT_MAX).default(0),
  gapCount: z.number().int().min(0).max(PG_INT_MAX).default(0),
  interrupted: z.boolean().default(false),
  baseRevision: z.number().int().min(1).max(PG_INT_MAX).optional(),
});

const syncSegmentsBodySchema = z.object({
  segments: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        startMs: z.number().int().min(0).max(PG_INT_MAX),
        endMs: z.number().int().min(0).max(PG_INT_MAX),
        text: z.string().max(50_000),
        source: z.enum(["microphone", "system"]),
        speakerId: z.string().max(128).nullable().optional(),
        final: z.boolean().default(true),
      }),
    )
    .max(5_000)
    .default([]),
  gaps: z
    .array(
      z.object({
        id: z.string().min(1).max(128),
        kind: z.enum([
          "discontinuity",
          "timestamp_error",
          "device_change",
          "stream_drop",
          "network_drop",
        ]),
        source: z.enum(["microphone", "system"]),
        startMs: z.number().int().min(0).max(PG_INT_MAX),
        durationMs: z.number().int().min(0).max(PG_INT_MAX),
        reason: z.string().max(500),
      }),
    )
    .max(2_000)
    .default([]),
});

const upsertNotesBodySchema = z.object({
  content: z.string().max(500_000),
  baseRevision: z.number().int().min(1).max(PG_INT_MAX).optional(),
});

const reviewStatusSchema = z.enum(["pending_review", "confirmed", "dismissed"]);

const upsertSummaryBodySchema = z.object({
  summaryVersionId: z.string().regex(MEETING_ID_REGEX),
  templateId: z.string().trim().min(1).max(64),
  summary: z.string().max(200_000),
  decisions: z
    .array(
      z.object({
        id: z.string().regex(MEETING_ID_REGEX),
        text: z.string().min(1).max(10_000),
        segmentIds: z.array(z.string().min(1).max(128)).max(500),
        status: reviewStatusSchema.default("pending_review"),
      }),
    )
    .max(500),
  actionItems: z
    .array(
      z.object({
        id: z.string().regex(MEETING_ID_REGEX),
        title: z.string().min(1).max(2_000),
        assignee: z.string().max(200).nullable(),
        dueDate: z.string().max(32).nullable(),
        segmentIds: z.array(z.string().min(1).max(128)).max(500),
        status: reviewStatusSchema.default("pending_review"),
      }),
    )
    .max(500),
  openQuestions: z.array(z.string().max(2_000)).max(200),
  topics: z.array(z.string().max(200)).max(200),
  baseRevision: z.number().int().min(1).max(PG_INT_MAX).optional(),
});

const updateSharingBodySchema = z.object({
  visibility: z.enum(MEETING_VISIBILITIES),
  sharedWithUserIds: z.array(z.string().uuid()).max(200).optional(),
  baseRevision: z.number().int().min(1).max(PG_INT_MAX).optional(),
});

function isValidMeetingId(value: string): boolean {
  return MEETING_ID_REGEX.test(value);
}

function isPrismaUniqueViolation(err: unknown): boolean {
  if (err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002") {
    return true;
  }
  return typeof err === "object" && err !== null && (err as { code?: unknown }).code === "P2002";
}

function serializeMeeting(meeting: {
  id: string;
  workspaceId: string;
  ownerId: string;
  title: string;
  type: string;
  visibility: string;
  sttProvider: string;
  status: string;
  failedStage: string | null;
  startedAt: Date;
  endedAt: Date | null;
  durationMs: number;
  billableDurationMs: number;
  gapCount: number;
  interrupted: boolean;
  syncRevision: number;
  createdAt: Date;
  updatedAt: Date;
}) {
  return {
    id: meeting.id,
    workspaceId: meeting.workspaceId,
    ownerId: meeting.ownerId,
    title: meeting.title,
    type: meeting.type,
    visibility: meeting.visibility,
    sttProvider: meeting.sttProvider,
    status: meeting.status,
    failedStage: meeting.failedStage,
    startedAt: meeting.startedAt.toISOString(),
    endedAt: meeting.endedAt ? meeting.endedAt.toISOString() : null,
    durationMs: meeting.durationMs,
    billableDurationMs: meeting.billableDurationMs,
    gapCount: meeting.gapCount,
    interrupted: meeting.interrupted,
    syncRevision: meeting.syncRevision,
    createdAt: meeting.createdAt.toISOString(),
    updatedAt: meeting.updatedAt.toISOString(),
  };
}

function sortedStringArraysEqual(a: readonly string[], b: readonly string[]): boolean {
  if (a.length !== b.length) return false;
  const sa = [...a].sort();
  const sb = [...b].sort();
  return sa.every((val, idx) => val === sb[idx]);
}

type MissingMeetingError = {
  kind: "error";
  status: 403 | 404 | 410;
  code: "forbidden" | "not_found" | "meeting_deleted";
  message: string;
  details?: Record<string, unknown>;
};

/**
 * Resolve o status HTTP quando `meetingId` não existe mais (e pode possuir tombstone).
 *
 * `DeletedMeetingTombstone` guarda apenas `(meetingId, deletedAt)` (INV-11). Para nunca
 * vazar a existência de IDs excluídos a outros workspaces, ex-membros ou terceiros do mesmo
 * workspace (precedência 404 / INV-07), só devolve `410 meeting_deleted` quando o próprio
 * autor da exclusão (`AuditLog` `meeting.deleted`) continua sendo membro ativo não-`viewer`
 * do workspace original (e, no upsert, do `expectedWorkspaceId`). Nos demais casos devolve `404`
 * (ou `403` se o autor foi rebaixado a `viewer`), sem jamais ressuscitar o registro.
 */
async function resolveMissingMeetingError(
  tx: TransactionClient | PrismaClient,
  meetingId: string,
  actorUserId: string,
  expectedWorkspaceId?: string,
): Promise<MissingMeetingError> {
  const tombstone = await tx.deletedMeetingTombstone.findUnique({
    where: { meetingId },
    select: { meetingId: true },
  });

  const deletionAudit = tombstone
    ? await tx.auditLog.findFirst({
        where: {
          resourceType: "meeting",
          resourceId: meetingId,
          action: "meeting.deleted",
          actorId: actorUserId,
          ...(expectedWorkspaceId ? { workspaceId: expectedWorkspaceId } : {}),
        },
        select: { workspaceId: true },
      })
    : null;

  const membership = deletionAudit
    ? await tx.membership.findUnique({
        where: {
          workspaceId_userId: { workspaceId: deletionAudit.workspaceId, userId: actorUserId },
        },
        select: { role: true },
      })
    : null;

  const outcome = evaluateTombstoneAccess({
    hasTombstone: tombstone !== null,
    auditMatchesActorWorkspace: deletionAudit !== null,
    actorRoleInAuditWorkspace: membership?.role ?? null,
  });

  if (outcome === "forbidden") {
    return {
      kind: "error",
      status: 403,
      code: "forbidden",
      message: "Sem permissão para editar esta reunião.",
    };
  }
  if (outcome === "gone") {
    return {
      kind: "error",
      status: 410,
      code: "meeting_deleted",
      message: "Esta reunião já foi excluída permanentemente e não pode ser recriada.",
    };
  }
  return {
    kind: "error",
    status: 404,
    code: "not_found",
    message: "Reunião não encontrada.",
  };
}

async function loadMeetingAccess(
  tx: TransactionClient | PrismaClient,
  meetingId: string,
  actorUserId: string,
): Promise<
  | { kind: "missing"; error: MissingMeetingError }
  | {
      kind: "found";
      meeting: {
        id: string;
        workspaceId: string;
        ownerId: string;
        visibility: "private" | "shared" | "workspace";
        syncRevision: number;
        shares: Array<{ userId: string }>;
      };
      actor: WorkspaceActor;
      target: MeetingAuthzTarget;
    }
> {
  const meeting = await tx.meeting.findUnique({
    where: { id: meetingId },
    select: {
      id: true,
      workspaceId: true,
      ownerId: true,
      visibility: true,
      syncRevision: true,
      shares: { select: { userId: true } },
    },
  });

  if (!meeting) {
    const error = await resolveMissingMeetingError(tx, meetingId, actorUserId);
    return { kind: "missing", error };
  }

  const [actorMembership, ownerMembership] = await Promise.all([
    tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: meeting.workspaceId, userId: actorUserId } },
      select: { role: true },
    }),
    tx.membership.findUnique({
      where: { workspaceId_userId: { workspaceId: meeting.workspaceId, userId: meeting.ownerId } },
      select: { id: true },
    }),
  ]);

  const actor: WorkspaceActor = {
    userId: actorUserId,
    workspaceId: meeting.workspaceId,
    role: actorMembership?.role ?? null,
  };
  const target: MeetingAuthzTarget = {
    workspaceId: meeting.workspaceId,
    ownerId: meeting.ownerId,
    ownerIsActiveMember: ownerMembership !== null,
    visibility: meeting.visibility,
    sharedWithUserIds: meeting.shares.map((s) => s.userId),
  };

  return { kind: "found", meeting, actor, target };
}

function canonicalSummaryFingerprint(payload: {
  templateId: string;
  summary: string;
  openQuestions: readonly string[];
  topics: readonly string[];
  decisions: ReadonlyArray<{
    id: string;
    text: string;
    segmentIds: readonly string[];
    status: string;
  }>;
  actionItems: ReadonlyArray<{
    id: string;
    title: string;
    assignee: string | null;
    dueDate: string | null;
    segmentIds: readonly string[];
    status: string;
  }>;
}): string {
  return JSON.stringify({
    templateId: payload.templateId,
    summary: payload.summary,
    openQuestions: payload.openQuestions,
    topics: payload.topics,
    decisions: [...payload.decisions]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((d) => ({ id: d.id, text: d.text, segmentIds: d.segmentIds, status: d.status })),
    actionItems: [...payload.actionItems]
      .sort((a, b) => a.id.localeCompare(b.id))
      .map((a) => ({
        id: a.id,
        title: a.title,
        assignee: a.assignee,
        dueDate: a.dueDate,
        segmentIds: a.segmentIds,
        status: a.status,
      })),
  });
}

export function registerMeetingRoutes(
  app: FastifyInstance,
  deps: {
    prisma: PrismaClient;
    requireAuth: ReturnType<typeof createRequireAuth>;
    /** Indexação incremental dos vetores locais (Spec 006); `null` sem modelo. */
    embeddingIndexer?: EmbeddingIndexer | null;
  },
): void {
  const { prisma, requireAuth } = deps;
  const embeddingIndexer = deps.embeddingIndexer ?? null;

  // GET /v1/meetings?workspaceId=<uuid>&cursor=<b64>&limit=<1..50>
  app.get("/v1/meetings", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const parsed = listMeetingsQuerySchema.safeParse(req.query);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Parâmetros de listagem inválidos."));
    }

    const { workspaceId, cursor, limit } = parsed.data;
    let decodedCursor: { startedAt: string; id: string } | null = null;
    if (cursor !== undefined) {
      decodedCursor = decodeMeetingCursor(cursor);
      if (!decodedCursor) {
        return reply
          .code(400)
          .send(createApiError("validation_error", "Cursor de paginação inválido."));
      }
    }

    const membership = await prisma.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: auth.userId } },
      select: { role: true },
    });
    if (!membership) {
      return reply.code(404).send(createApiError("not_found", "Workspace não encontrado."));
    }

    // INV-07: filtro de membership ativa, tenant e visibilidade aplicado diretamente no SQL.
    const andClauses: Prisma.MeetingWhereInput[] = [
      { workspaceId },
      { workspace: { memberships: { some: { userId: auth.userId } } } },
      {
        OR: [
          { ownerId: auth.userId },
          { visibility: "workspace" },
          {
            AND: [{ visibility: "shared" }, { shares: { some: { userId: auth.userId } } }],
          },
        ],
      },
    ];

    if (decodedCursor) {
      const cursorDate = new Date(decodedCursor.startedAt);
      andClauses.push({
        OR: [
          { startedAt: { lt: cursorDate } },
          { AND: [{ startedAt: cursorDate }, { id: { lt: decodedCursor.id } }] },
        ],
      });
    }

    const rows = await prisma.meeting.findMany({
      where: { AND: andClauses },
      orderBy: [{ startedAt: "desc" }, { id: "desc" }],
      take: limit + 1,
    });

    const hasMore = rows.length > limit;
    const page = hasMore ? rows.slice(0, limit) : rows;
    const last = page[page.length - 1];
    const nextCursor = hasMore && last ? encodeMeetingCursor(last.startedAt, last.id) : null;

    return reply.code(200).send({
      items: page.map(serializeMeeting),
      nextCursor,
    });
  });

  // PUT /v1/meetings/:id — upsert idempotente + revisão otimista + anti-ressurreição (INV-11/INV-15)
  app.put("/v1/meetings/:id", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(400).send(createApiError("validation_error", "ID de reunião inválido."));
    }

    const parsed = upsertMeetingBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Payload de reunião inválido."));
    }

    const body = parsed.data;
    if (!isCoherentMeetingStatus(body.status, body.failedStage)) {
      return reply
        .code(400)
        .send(
          createApiError(
            "validation_error",
            "Combinação de status e failedStage viola a máquina de estados (INV-06).",
          ),
        );
    }

    const startedAt = new Date(body.startedAt);
    const endedAt = body.endedAt ? new Date(body.endedAt) : null;
    if (endedAt && endedAt.getTime() < startedAt.getTime()) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "endedAt não pode ser anterior a startedAt."));
    }

    const outcome = await prisma.$transaction(async (tx) => {
      // Serializa PUT e DELETE concorrentes por meetingId (INV-11).
      await acquireMeetingAdvisoryLock(tx, meetingId);

      const existing = await tx.meeting.findUnique({
        where: { id: meetingId },
        include: { shares: { select: { userId: true } } },
      });

      if (!existing) {
        // Verifica permissão de criação no workspace antes de expor tombstone.
        const actorMembership = await tx.membership.findUnique({
          where: { workspaceId_userId: { workspaceId: body.workspaceId, userId: auth.userId } },
          select: { role: true },
        });
        const createDecision = authorizeWorkspaceCreateMeeting(
          {
            userId: auth.userId,
            workspaceId: body.workspaceId,
            role: actorMembership?.role ?? null,
          },
          body.workspaceId,
        );
        if (!createDecision.allowed) {
          return {
            kind: "error" as const,
            status: createDecision.status,
            code: createDecision.code,
            message:
              createDecision.status === 404
                ? "Workspace não encontrado."
                : "Sem permissão para criar reuniões neste workspace.",
          };
        }

        const tombstone = await tx.deletedMeetingTombstone.findUnique({
          where: { meetingId },
          select: { meetingId: true },
        });
        if (tombstone) {
          return resolveMissingMeetingError(tx, meetingId, auth.userId, body.workspaceId);
        }

        if (body.baseRevision !== undefined) {
          return {
            kind: "error" as const,
            status: 409,
            code: "stale_revision",
            message: "Revisão da reunião está desatualizada.",
            details: { currentRevision: 0 },
          };
        }

        const created = await tx.meeting.create({
          data: {
            id: meetingId,
            workspaceId: body.workspaceId,
            ownerId: auth.userId,
            title: body.title,
            type: body.type,
            visibility: body.visibility ?? "private",
            sttProvider: body.sttProvider,
            status: body.status,
            failedStage: body.failedStage,
            startedAt,
            endedAt,
            durationMs: body.durationMs,
            billableDurationMs: body.billableDurationMs,
            gapCount: body.gapCount,
            interrupted: body.interrupted,
            syncRevision: 1,
          },
        });
        return { kind: "ok" as const, status: 201, meeting: created };
      }

      // Nunca permite mover reunião entre workspaces nem vazar existência cross-tenant.
      if (existing.workspaceId !== body.workspaceId) {
        return {
          kind: "error" as const,
          status: 404,
          code: "not_found",
          message: "Reunião não encontrada.",
        };
      }

      const [actorMembership, ownerMembership] = await Promise.all([
        tx.membership.findUnique({
          where: { workspaceId_userId: { workspaceId: existing.workspaceId, userId: auth.userId } },
          select: { role: true },
        }),
        tx.membership.findUnique({
          where: {
            workspaceId_userId: { workspaceId: existing.workspaceId, userId: existing.ownerId },
          },
          select: { id: true },
        }),
      ]);

      const writeDecision = authorizeMeetingWrite(
        {
          userId: auth.userId,
          workspaceId: existing.workspaceId,
          role: actorMembership?.role ?? null,
        },
        {
          workspaceId: existing.workspaceId,
          ownerId: existing.ownerId,
          ownerIsActiveMember: ownerMembership !== null,
          visibility: existing.visibility,
          sharedWithUserIds: existing.shares.map((s) => s.userId),
        },
      );
      if (!writeDecision.allowed) {
        return {
          kind: "error" as const,
          status: writeDecision.status,
          code: writeDecision.code,
          message:
            writeDecision.status === 404
              ? "Reunião não encontrada."
              : "Sem permissão para editar esta reunião.",
        };
      }

      const targetVisibility = body.visibility ?? existing.visibility;
      const samePayload =
        existing.title === body.title &&
        existing.type === body.type &&
        existing.visibility === targetVisibility &&
        existing.sttProvider === body.sttProvider &&
        existing.status === body.status &&
        existing.failedStage === body.failedStage &&
        existing.startedAt.getTime() === startedAt.getTime() &&
        (existing.endedAt?.getTime() ?? null) === (endedAt?.getTime() ?? null) &&
        existing.durationMs === body.durationMs &&
        existing.billableDurationMs === body.billableDurationMs &&
        existing.gapCount === body.gapCount &&
        existing.interrupted === body.interrupted;

      const verdict = evaluateOptimisticRevision({
        currentRevision: existing.syncRevision,
        baseRevision: body.baseRevision,
        samePayload,
      });

      if (verdict === "conflict") {
        return {
          kind: "error" as const,
          status: 409,
          code: "stale_revision",
          message:
            "Revisão da reunião está desatualizada; sincronize o estado atual antes de editar.",
          details: { currentRevision: existing.syncRevision },
        };
      }

      if (verdict === "noop") {
        return { kind: "ok" as const, status: 200, meeting: existing };
      }

      if (targetVisibility !== "shared" && existing.visibility === "shared") {
        await tx.meetingShare.deleteMany({ where: { meetingId } });
      }

      const updated = await tx.meeting.update({
        where: { id: meetingId },
        data: {
          title: body.title,
          type: body.type,
          visibility: targetVisibility,
          sttProvider: body.sttProvider,
          status: body.status,
          failedStage: body.failedStage,
          startedAt,
          endedAt,
          durationMs: body.durationMs,
          billableDurationMs: body.billableDurationMs,
          gapCount: body.gapCount,
          interrupted: body.interrupted,
          syncRevision: existing.syncRevision + 1,
        },
      });

      if (targetVisibility !== existing.visibility) {
        await tx.auditLog.create({
          data: {
            workspaceId: existing.workspaceId,
            actorId: auth.userId,
            action: "meeting.sharing.updated",
            resourceType: "meeting",
            resourceId: meetingId,
          },
        });
      }

      return { kind: "ok" as const, status: 200, meeting: updated };
    });

    if (outcome.kind === "error") {
      return reply
        .code(outcome.status)
        .send(createApiError(outcome.code, outcome.message, outcome.details));
    }

    return reply.code(outcome.status).send({ meeting: serializeMeeting(outcome.meeting) });
  });

  // GET /v1/meetings/:id
  app.get("/v1/meetings/:id", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const meeting = await prisma.meeting.findUnique({
      where: { id: meetingId },
      include: {
        shares: { select: { userId: true }, orderBy: { createdAt: "asc" } },
        segments: { orderBy: [{ startMs: "asc" }, { id: "asc" }] },
        gaps: { orderBy: [{ startMs: "asc" }, { id: "asc" }] },
        note: true,
        summaryVersions: {
          orderBy: { createdAt: "desc" },
          take: 1,
          include: {
            decisions: { orderBy: { id: "asc" } },
            actionItems: { orderBy: { id: "asc" } },
          },
        },
      },
    });

    if (!meeting) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const [actorMembership, ownerMembership] = await Promise.all([
      prisma.membership.findUnique({
        where: { workspaceId_userId: { workspaceId: meeting.workspaceId, userId: auth.userId } },
        select: { role: true },
      }),
      prisma.membership.findUnique({
        where: {
          workspaceId_userId: { workspaceId: meeting.workspaceId, userId: meeting.ownerId },
        },
        select: { id: true },
      }),
    ]);

    const readDecision = authorizeMeetingRead(
      {
        userId: auth.userId,
        workspaceId: meeting.workspaceId,
        role: actorMembership?.role ?? null,
      },
      {
        workspaceId: meeting.workspaceId,
        ownerId: meeting.ownerId,
        ownerIsActiveMember: ownerMembership !== null,
        visibility: meeting.visibility,
        sharedWithUserIds: meeting.shares.map((s) => s.userId),
      },
    );
    if (!readDecision.allowed) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const latestSummary = meeting.summaryVersions[0] ?? null;

    return reply.code(200).send({
      meeting: serializeMeeting(meeting),
      segments: meeting.segments.map((s) => ({
        id: s.id,
        startMs: s.startMs,
        endMs: s.endMs,
        text: s.text,
        source: s.source,
        speakerId: s.speakerId ?? undefined,
        final: s.final,
      })),
      gaps: meeting.gaps.map((g) => ({
        id: g.id,
        meetingId: g.meetingId,
        kind: g.kind,
        source: g.source,
        startMs: g.startMs,
        durationMs: g.durationMs,
        reason: g.reason,
      })),
      note: meeting.note
        ? {
            content: meeting.note.content,
            revision: meeting.note.revision,
            updatedAt: meeting.note.updatedAt.toISOString(),
          }
        : null,
      latestSummary: latestSummary
        ? {
            id: latestSummary.id,
            meetingId: latestSummary.meetingId,
            templateId: latestSummary.templateId,
            summary: latestSummary.summary,
            openQuestions: latestSummary.openQuestionsJson,
            topics: latestSummary.topicsJson,
            revision: latestSummary.revision,
            createdAt: latestSummary.createdAt.toISOString(),
            updatedAt: latestSummary.updatedAt.toISOString(),
            decisions: latestSummary.decisions.map((d) => ({
              id: d.id,
              text: d.text,
              segmentIds: d.segmentIdsJson,
              status: d.status,
            })),
            actionItems: latestSummary.actionItems.map((a) => ({
              id: a.id,
              title: a.title,
              assignee: a.assignee,
              dueDate: a.dueDate,
              segmentIds: a.segmentIdsJson,
              status: a.status,
            })),
          }
        : null,
      ...(meeting.ownerId === auth.userId
        ? { sharedWithUserIds: meeting.shares.map((s) => s.userId) }
        : {}),
    });
  });

  // PUT /v1/meetings/:id/segments — aditivo e idempotente por ID (INV-02/INV-15)
  app.put("/v1/meetings/:id/segments", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const parsed = syncSegmentsBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Payload de segmentos ou lacunas inválido."));
    }

    const timingCheck = validateSegmentBatch(parsed.data.segments);
    if (!timingCheck.ok) {
      return reply.code(400).send(createApiError("validation_error", timingCheck.reason));
    }

    const segIds = parsed.data.segments.map((s) => s.id);
    const gapIds = parsed.data.gaps.map((g) => g.id);
    if (new Set(segIds).size !== segIds.length || new Set(gapIds).size !== gapIds.length) {
      return reply
        .code(400)
        .send(
          createApiError("validation_error", "IDs duplicados no lote de segmentos ou lacunas."),
        );
    }

    let outcome:
      | { kind: "ok"; segmentCount: number; gapCount: number; newFinalSegments: number }
      | { kind: "error"; status: number; code: string; message: string };
    try {
      outcome = await prisma.$transaction(async (tx) => {
        await acquireMeetingAdvisoryLock(tx, meetingId);

        const access = await loadMeetingAccess(tx, meetingId, auth.userId);
        if (access.kind === "missing") {
          return access.error;
        }

        const decision = authorizeMeetingWrite(access.actor, access.target);
        if (!decision.allowed) {
          return {
            kind: "error" as const,
            status: decision.status,
            code: decision.code,
            message:
              decision.status === 404
                ? "Reunião não encontrada."
                : "Sem permissão para sincronizar segmentos desta reunião.",
          };
        }

        // Verifica colisões (outra reunião) e divergências (mesma reunião, payload diferente)
        // devolvendo resposta uniforme sem confirmar existência em outra reunião.
        const existingSegmentIds = new Set<string>();
        if (segIds.length > 0) {
          const existingSegs = await tx.transcriptSegment.findMany({
            where: { id: { in: segIds } },
          });
          const existingById = new Map(existingSegs.map((s) => [s.id, s]));
          for (const incoming of parsed.data.segments) {
            const prev = existingById.get(incoming.id);
            if (!prev) continue;
            const sameContent =
              prev.meetingId === meetingId &&
              prev.startMs === incoming.startMs &&
              prev.endMs === incoming.endMs &&
              prev.text === incoming.text &&
              prev.source === incoming.source &&
              prev.speakerId === (incoming.speakerId ?? null) &&
              prev.final === incoming.final;
            if (!sameContent) {
              return {
                kind: "error" as const,
                status: 409,
                code: "conflict",
                message: "Conflito de identificador no lote.",
              };
            }
            existingSegmentIds.add(incoming.id);
          }
        }

        const existingGapIds = new Set<string>();
        if (gapIds.length > 0) {
          const existingGaps = await tx.captureGap.findMany({
            where: { id: { in: gapIds } },
          });
          const existingById = new Map(existingGaps.map((g) => [g.id, g]));
          for (const incoming of parsed.data.gaps) {
            const prev = existingById.get(incoming.id);
            if (!prev) continue;
            const sameContent =
              prev.meetingId === meetingId &&
              prev.kind === incoming.kind &&
              prev.source === incoming.source &&
              prev.startMs === incoming.startMs &&
              prev.durationMs === incoming.durationMs &&
              prev.reason === incoming.reason;
            if (!sameContent) {
              return {
                kind: "error" as const,
                status: 409,
                code: "conflict",
                message: "Conflito de identificador no lote.",
              };
            }
            existingGapIds.add(incoming.id);
          }
        }

        // Sem skipDuplicates: duplicatas legítimas desta reunião já foram filtradas sob advisory lock;
        // qualquer violação P2002 aqui indica colisão concorrente com outra reunião e reverte para 409.
        const newSegments = parsed.data.segments.filter((s) => !existingSegmentIds.has(s.id));
        if (newSegments.length > 0) {
          await tx.transcriptSegment.createMany({
            data: newSegments.map((s) => ({
              id: s.id,
              meetingId,
              startMs: s.startMs,
              endMs: s.endMs,
              text: s.text,
              source: s.source,
              speakerId: s.speakerId ?? null,
              final: s.final,
            })),
          });
        }

        const newGaps = parsed.data.gaps.filter((g) => !existingGapIds.has(g.id));
        if (newGaps.length > 0) {
          await tx.captureGap.createMany({
            data: newGaps.map((g) => ({
              id: g.id,
              meetingId,
              kind: g.kind,
              source: g.source,
              startMs: g.startMs,
              durationMs: g.durationMs,
              reason: g.reason,
            })),
          });
        }

        const [segmentCount, gapCount] = await Promise.all([
          tx.transcriptSegment.count({ where: { meetingId } }),
          tx.captureGap.count({ where: { meetingId } }),
        ]);

        return {
          kind: "ok" as const,
          segmentCount,
          gapCount,
          newFinalSegments: newSegments.filter((s) => s.final).length,
        };
      });
    } catch (err) {
      if (isPrismaUniqueViolation(err)) {
        return reply
          .code(409)
          .send(createApiError("conflict", "Conflito de identificador no lote."));
      }
      throw err;
    }

    if (outcome.kind === "error") {
      return reply.code(outcome.status).send(createApiError(outcome.code, outcome.message));
    }

    // Indexação incremental fora da transação e da resposta: falha de vetorização nunca
    // falha o sync nem apaga a transcrição; o pendente fica para a próxima passada.
    if (outcome.newFinalSegments > 0) {
      embeddingIndexer?.schedule(meetingId);
    }

    return reply.code(200).send({
      segmentCount: outcome.segmentCount,
      gapCount: outcome.gapCount,
    });
  });

  // PUT /v1/meetings/:id/notes — revisão otimista + retry idempotente
  app.put("/v1/meetings/:id/notes", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const parsed = upsertNotesBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(createApiError("validation_error", "Payload de nota inválido."));
    }

    const outcome = await prisma.$transaction(async (tx) => {
      await acquireMeetingAdvisoryLock(tx, meetingId);

      const access = await loadMeetingAccess(tx, meetingId, auth.userId);
      if (access.kind === "missing") {
        return access.error;
      }

      const decision = authorizeMeetingWrite(access.actor, access.target);
      if (!decision.allowed) {
        return {
          kind: "error" as const,
          status: decision.status,
          code: decision.code,
          message:
            decision.status === 404
              ? "Reunião não encontrada."
              : "Sem permissão para editar notas desta reunião.",
        };
      }

      const existingNote = await tx.note.findUnique({ where: { meetingId } });
      if (!existingNote) {
        if (parsed.data.baseRevision !== undefined) {
          return {
            kind: "error" as const,
            status: 409,
            code: "stale_revision",
            message: "Revisão da nota está desatualizada.",
            details: { currentRevision: 0 },
          };
        }
        const created = await tx.note.create({
          data: { meetingId, content: parsed.data.content, revision: 1 },
        });
        return { kind: "ok" as const, note: created };
      }

      const verdict = evaluateOptimisticRevision({
        currentRevision: existingNote.revision,
        baseRevision: parsed.data.baseRevision,
        samePayload: existingNote.content === parsed.data.content,
      });

      if (verdict === "conflict") {
        return {
          kind: "error" as const,
          status: 409,
          code: "stale_revision",
          message: "Revisão da nota está desatualizada.",
          details: { currentRevision: existingNote.revision },
        };
      }

      if (verdict === "noop") {
        return { kind: "ok" as const, note: existingNote };
      }

      const updated = await tx.note.update({
        where: { meetingId },
        data: {
          content: parsed.data.content,
          revision: existingNote.revision + 1,
        },
      });
      return { kind: "ok" as const, note: updated };
    });

    if (outcome.kind === "error") {
      return reply
        .code(outcome.status)
        .send(createApiError(outcome.code, outcome.message, outcome.details));
    }

    return reply.code(200).send({
      note: {
        content: outcome.note.content,
        revision: outcome.note.revision,
        updatedAt: outcome.note.updatedAt.toISOString(),
      },
    });
  });

  // PUT /v1/meetings/:id/summary — validado via @pauta/ai-engine (INV-05), idempotente + revisão otimista
  app.put("/v1/meetings/:id/summary", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const parsed = upsertSummaryBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Payload de resumo inválido."));
    }
    const body = parsed.data;

    // Garante IDs únicos dentro do próprio payload.
    const decisionIds = body.decisions.map((d) => d.id);
    const actionItemIds = body.actionItems.map((a) => a.id);
    if (
      new Set(decisionIds).size !== decisionIds.length ||
      new Set(actionItemIds).size !== actionItemIds.length
    ) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "IDs duplicados em decisões ou tarefas."));
    }

    let outcome:
      | {
          kind: "error";
          status: number;
          code: string;
          message: string;
          details?: Record<string, unknown>;
        }
      | {
          kind: "ok";
          status: number;
          summary: Prisma.SummaryVersionGetPayload<{
            include: { decisions: true; actionItems: true };
          }>;
        };
    try {
      outcome = await prisma.$transaction(async (tx) => {
        await acquireMeetingAdvisoryLock(tx, meetingId);

        const access = await loadMeetingAccess(tx, meetingId, auth.userId);
        if (access.kind === "missing") {
          return access.error;
        }

        const decision = authorizeMeetingWrite(access.actor, access.target);
        if (!decision.allowed) {
          return {
            kind: "error" as const,
            status: decision.status,
            code: decision.code,
            message:
              decision.status === 404
                ? "Reunião não encontrada."
                : "Sem permissão para sincronizar resumo desta reunião.",
          };
        }

        // INV-05: valida contra @pauta/ai-engine (todos os segmentIds existem na reunião e datas ISO reais).
        // Passa "pending_review" apenas para o validador de contrato de saída de IA; o status revisado
        // pelo usuário (validado por reviewStatusSchema) é preservado na persistência.
        const meetingSegments = await tx.transcriptSegment.findMany({
          where: { meetingId },
          select: { id: true },
        });
        const allowedSegmentIds = new Set(meetingSegments.map((s) => s.id));
        const aiValidation = validateMeetingSummary(
          {
            summary: body.summary,
            decisions: body.decisions.map((d) => ({ text: d.text, segmentIds: d.segmentIds })),
            actionItems: body.actionItems.map((a) => ({
              title: a.title,
              assignee: a.assignee,
              dueDate: a.dueDate,
              segmentIds: a.segmentIds,
              status: "pending_review",
            })),
            openQuestions: body.openQuestions,
            topics: body.topics,
          },
          allowedSegmentIds,
        );
        if (!aiValidation.ok) {
          return {
            kind: "error" as const,
            status: 400,
            code: "validation_error",
            message: "Resumo viola o schema ou referências de evidência (INV-05).",
            details: { errors: aiValidation.errors },
          };
        }

        const existingSummary = await tx.summaryVersion.findUnique({
          where: { id: body.summaryVersionId },
          include: {
            decisions: { orderBy: { id: "asc" } },
            actionItems: { orderBy: { id: "asc" } },
          },
        });

        if (existingSummary && existingSummary.meetingId !== meetingId) {
          return {
            kind: "error" as const,
            status: 409,
            code: "conflict",
            message: "Conflito de identificador no resumo.",
          };
        }

        // Verifica colisões de IDs de Decision/ActionItem com outras versões ou reuniões.
        if (decisionIds.length > 0) {
          const foreignDecision = await tx.decision.findFirst({
            where: {
              id: { in: decisionIds },
              OR: [
                { meetingId: { not: meetingId } },
                { summaryVersionId: { not: body.summaryVersionId } },
              ],
            },
            select: { id: true },
          });
          if (foreignDecision) {
            return {
              kind: "error" as const,
              status: 409,
              code: "conflict",
              message: "Conflito de identificador no resumo.",
            };
          }
        }

        if (actionItemIds.length > 0) {
          const foreignAction = await tx.actionItem.findFirst({
            where: {
              id: { in: actionItemIds },
              OR: [
                { meetingId: { not: meetingId } },
                { summaryVersionId: { not: body.summaryVersionId } },
              ],
            },
            select: { id: true },
          });
          if (foreignAction) {
            return {
              kind: "error" as const,
              status: 409,
              code: "conflict",
              message: "Conflito de identificador no resumo.",
            };
          }
        }

        if (!existingSummary) {
          if (body.baseRevision !== undefined) {
            return {
              kind: "error" as const,
              status: 409,
              code: "stale_revision",
              message: "Revisão do resumo está desatualizada.",
              details: { currentRevision: 0 },
            };
          }
          const created = await tx.summaryVersion.create({
            data: {
              id: body.summaryVersionId,
              meetingId,
              templateId: body.templateId,
              summary: body.summary,
              openQuestionsJson: body.openQuestions,
              topicsJson: body.topics,
              revision: 1,
              outboxEvents: {
                create: { eventType: "meeting_processed", summaryRevision: 1 },
              },
              decisions: {
                create: body.decisions.map((d) => ({
                  id: d.id,
                  text: d.text,
                  segmentIdsJson: d.segmentIds,
                  status: d.status,
                })),
              },
              actionItems: {
                create: body.actionItems.map((a) => ({
                  id: a.id,
                  title: a.title,
                  assignee: a.assignee,
                  dueDate: a.dueDate,
                  segmentIdsJson: a.segmentIds,
                  status: a.status,
                })),
              },
            },
            include: {
              decisions: { orderBy: { id: "asc" } },
              actionItems: { orderBy: { id: "asc" } },
            },
          });
          return { kind: "ok" as const, status: 201, summary: created };
        }

        const incomingFp = canonicalSummaryFingerprint({
          templateId: body.templateId,
          summary: body.summary,
          openQuestions: body.openQuestions,
          topics: body.topics,
          decisions: body.decisions,
          actionItems: body.actionItems,
        });
        const existingFp = canonicalSummaryFingerprint({
          templateId: existingSummary.templateId,
          summary: existingSummary.summary,
          openQuestions: existingSummary.openQuestionsJson as string[],
          topics: existingSummary.topicsJson as string[],
          decisions: existingSummary.decisions.map((d) => ({
            id: d.id,
            text: d.text,
            segmentIds: d.segmentIdsJson as string[],
            status: d.status,
          })),
          actionItems: existingSummary.actionItems.map((a) => ({
            id: a.id,
            title: a.title,
            assignee: a.assignee,
            dueDate: a.dueDate,
            segmentIds: a.segmentIdsJson as string[],
            status: a.status,
          })),
        });

        const verdict = evaluateOptimisticRevision({
          currentRevision: existingSummary.revision,
          baseRevision: body.baseRevision,
          samePayload: incomingFp === existingFp,
        });

        if (verdict === "conflict") {
          return {
            kind: "error" as const,
            status: 409,
            code: "stale_revision",
            message: "Revisão do resumo está desatualizada.",
            details: { currentRevision: existingSummary.revision },
          };
        }

        if (verdict === "noop") {
          return { kind: "ok" as const, status: 200, summary: existingSummary };
        }

        await tx.decision.deleteMany({ where: { summaryVersionId: existingSummary.id } });
        await tx.actionItem.deleteMany({ where: { summaryVersionId: existingSummary.id } });

        const nextRevision = existingSummary.revision + 1;
        const updated = await tx.summaryVersion.update({
          where: { id: existingSummary.id },
          data: {
            templateId: body.templateId,
            summary: body.summary,
            openQuestionsJson: body.openQuestions,
            topicsJson: body.topics,
            revision: nextRevision,
            outboxEvents: {
              create: { eventType: "meeting_processed", summaryRevision: nextRevision },
            },
            decisions: {
              create: body.decisions.map((d) => ({
                id: d.id,
                text: d.text,
                segmentIdsJson: d.segmentIds,
                status: d.status,
              })),
            },
            actionItems: {
              create: body.actionItems.map((a) => ({
                id: a.id,
                title: a.title,
                assignee: a.assignee,
                dueDate: a.dueDate,
                segmentIdsJson: a.segmentIds,
                status: a.status,
              })),
            },
          },
          include: {
            decisions: { orderBy: { id: "asc" } },
            actionItems: { orderBy: { id: "asc" } },
          },
        });

        return { kind: "ok" as const, status: 200, summary: updated };
      });
    } catch (err) {
      if (isPrismaUniqueViolation(err)) {
        return reply
          .code(409)
          .send(createApiError("conflict", "Conflito de identificador no resumo."));
      }
      throw err;
    }

    if (outcome.kind === "error") {
      return reply
        .code(outcome.status)
        .send(createApiError(outcome.code, outcome.message, outcome.details));
    }

    const s = outcome.summary;
    return reply.code(outcome.status).send({
      summary: {
        id: s.id,
        meetingId: s.meetingId,
        templateId: s.templateId,
        summary: s.summary,
        openQuestions: s.openQuestionsJson,
        topics: s.topicsJson,
        revision: s.revision,
        createdAt: s.createdAt.toISOString(),
        updatedAt: s.updatedAt.toISOString(),
        decisions: s.decisions.map((d) => ({
          id: d.id,
          text: d.text,
          segmentIds: d.segmentIdsJson,
          status: d.status,
        })),
        actionItems: s.actionItems.map((a) => ({
          id: a.id,
          title: a.title,
          assignee: a.assignee,
          dueDate: a.dueDate,
          segmentIds: a.segmentIdsJson,
          status: a.status,
        })),
      },
    });
  });

  // PUT /v1/meetings/:id/sharing
  app.put("/v1/meetings/:id/sharing", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const parsed = updateSharingBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Payload de compartilhamento inválido."));
    }
    const body = parsed.data;

    type SharingOutcome =
      | { kind: "retry"; workspaceId: string }
      | {
          kind: "error";
          status: number;
          code: string;
          message: string;
          details?: Record<string, unknown>;
        }
      | {
          kind: "ok";
          visibility: string;
          sharedWithUserIds: string[];
          syncRevision: number;
        };

    let knownWorkspaceId: string | null = null;
    let outcome: SharingOutcome = {
      kind: "error",
      status: 404,
      code: "not_found",
      message: "Reunião não encontrada.",
    };

    for (let attempt = 0; attempt < 2; attempt++) {
      outcome = await prisma.$transaction(async (tx): Promise<SharingOutcome> => {
        // Hierarquia estrita de locks (Level 1 -> Level 2) para evitar deadlock E impedir
        // MeetingShare residual em corrida com DELETE /v1/workspaces/:id/members/:userId:
        // adquire FOR SHARE no workspace ANTES do advisory lock da reunião.
        let lockedWorkspaceId: string | null = knownWorkspaceId;
        if (!lockedWorkspaceId) {
          const meta = await tx.meeting.findUnique({
            where: { id: meetingId },
            select: { workspaceId: true },
          });
          lockedWorkspaceId = meta?.workspaceId ?? null;
        }
        if (lockedWorkspaceId) {
          await acquireWorkspaceShareLock(tx, lockedWorkspaceId);
        }

        await acquireMeetingAdvisoryLock(tx, meetingId);

        const access = await loadMeetingAccess(tx, meetingId, auth.userId);
        if (access.kind === "missing") {
          return access.error;
        }

        if (lockedWorkspaceId !== access.meeting.workspaceId) {
          return { kind: "retry", workspaceId: access.meeting.workspaceId };
        }

        const decision = authorizeMeetingShare(access.actor, access.target);
        if (!decision.allowed) {
          return {
            kind: "error",
            status: decision.status,
            code: decision.code,
            message:
              decision.status === 404
                ? "Reunião não encontrada."
                : "Sem permissão para alterar compartilhamento desta reunião.",
          };
        }

        const targetShareUserIds =
          body.visibility !== "shared"
            ? []
            : [
                ...new Set(
                  (body.sharedWithUserIds ?? []).filter(
                    (uid) => isValidUuid(uid) && uid !== access.meeting.ownerId,
                  ),
                ),
              ];

        if (targetShareUserIds.length > 0) {
          const activeMembers = await tx.membership.findMany({
            where: {
              workspaceId: access.meeting.workspaceId,
              userId: { in: targetShareUserIds },
            },
            select: { userId: true },
          });
          if (activeMembers.length !== targetShareUserIds.length) {
            return {
              kind: "error",
              status: 400,
              code: "validation_error",
              message: "Todos os usuários compartilhados devem ser membros ativos do workspace.",
            };
          }
        }

        const currentShareIds = access.meeting.shares.map((s) => s.userId);
        const samePayload =
          access.meeting.visibility === body.visibility &&
          sortedStringArraysEqual(currentShareIds, targetShareUserIds);

        const verdict = evaluateOptimisticRevision({
          currentRevision: access.meeting.syncRevision,
          baseRevision: body.baseRevision,
          samePayload,
        });

        if (verdict === "conflict") {
          return {
            kind: "error",
            status: 409,
            code: "stale_revision",
            message: "Revisão da reunião está desatualizada.",
            details: { currentRevision: access.meeting.syncRevision },
          };
        }

        if (verdict === "noop") {
          return {
            kind: "ok",
            visibility: access.meeting.visibility,
            sharedWithUserIds: currentShareIds,
            syncRevision: access.meeting.syncRevision,
          };
        }

        await tx.meetingShare.deleteMany({ where: { meetingId } });
        if (targetShareUserIds.length > 0) {
          await tx.meetingShare.createMany({
            data: targetShareUserIds.map((userId) => ({
              meetingId,
              userId,
              grantedById: auth.userId,
            })),
            skipDuplicates: true,
          });
        }

        const updated = await tx.meeting.update({
          where: { id: meetingId },
          data: {
            visibility: body.visibility,
            syncRevision: access.meeting.syncRevision + 1,
          },
          select: { visibility: true, syncRevision: true },
        });

        await tx.auditLog.create({
          data: {
            workspaceId: access.meeting.workspaceId,
            actorId: auth.userId,
            action: "meeting.sharing.updated",
            resourceType: "meeting",
            resourceId: meetingId,
          },
        });

        return {
          kind: "ok",
          visibility: updated.visibility,
          sharedWithUserIds: targetShareUserIds,
          syncRevision: updated.syncRevision,
        };
      });

      if (outcome.kind !== "retry") break;
      knownWorkspaceId = outcome.workspaceId;
    }

    if (outcome.kind !== "ok") {
      if (outcome.kind === "retry") {
        return reply
          .code(409)
          .send(createApiError("conflict", "Conflito concorrente ao atualizar compartilhamento."));
      }
      return reply
        .code(outcome.status)
        .send(createApiError(outcome.code, outcome.message, outcome.details));
    }

    return reply.code(200).send({
      visibility: outcome.visibility,
      sharedWithUserIds: outcome.sharedWithUserIds,
      syncRevision: outcome.syncRevision,
    });
  });

  // DELETE /v1/meetings/:id — cascata + tombstone sob advisory lock (INV-11)
  app.delete("/v1/meetings/:id", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: meetingId } = req.params as { id: string };
    if (!isValidMeetingId(meetingId)) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const outcome = await prisma.$transaction(async (tx) => {
      await acquireMeetingAdvisoryLock(tx, meetingId);

      const access = await loadMeetingAccess(tx, meetingId, auth.userId);
      if (access.kind === "missing") {
        return {
          kind: "error" as const,
          status: 404,
          code: "not_found",
          message: "Reunião não encontrada.",
        };
      }

      const decision = authorizeMeetingDelete(access.actor, access.target);
      if (!decision.allowed) {
        return {
          kind: "error" as const,
          status: decision.status,
          code: decision.code,
          message:
            decision.status === 404
              ? "Reunião não encontrada."
              : "Sem permissão para excluir esta reunião.",
        };
      }

      await tx.meeting.delete({ where: { id: meetingId } });
      await tx.deletedMeetingTombstone.upsert({
        where: { meetingId },
        update: {},
        create: { meetingId },
      });

      await tx.auditLog.create({
        data: {
          workspaceId: access.meeting.workspaceId,
          actorId: auth.userId,
          action: "meeting.deleted",
          resourceType: "meeting",
          resourceId: meetingId,
        },
      });

      return { kind: "ok" as const };
    });

    if (outcome.kind === "error") {
      return reply.code(outcome.status).send(createApiError(outcome.code, outcome.message));
    }

    return reply.code(204).send();
  });
}
