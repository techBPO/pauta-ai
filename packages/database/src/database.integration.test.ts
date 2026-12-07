import { createLocalId } from "@pauta/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceRowLock,
  createDatabaseClient,
  type DatabaseHandle,
  normalizeEmail,
} from "./index.ts";

const databaseUrl = process.env.DATABASE_URL?.trim();
if (!databaseUrl) {
  throw new Error(
    "DATABASE_URL precisa estar definida para executar src/database.integration.test.ts.",
  );
}

describe("@pauta/database (PostgreSQL integration)", () => {
  let db: DatabaseHandle;

  beforeAll(() => {
    db = createDatabaseClient(databaseUrl);
  });

  beforeEach(async () => {
    await db.prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "audit_logs",
        "action_items",
        "decisions",
        "summary_versions",
        "notes",
        "capture_gaps",
        "transcript_segments",
        "meeting_shares",
        "deleted_meeting_tombstones",
        "meetings",
        "memberships",
        "workspaces",
        "auth_sessions",
        "users"
      CASCADE
    `);
  });

  afterAll(async () => {
    await db.disconnect();
  });

  it("exclui reunião em cascata (INV-11) removendo todas as tabelas filhas e preserva tombstone mínima", async () => {
    const owner = await db.prisma.user.create({
      data: {
        email: normalizeEmail("owner@example.com"),
        name: "Owner",
        passwordHash: "scrypt:salt:hash",
      },
    });
    const member = await db.prisma.user.create({
      data: {
        email: normalizeEmail("member@example.com"),
        name: "Member",
        passwordHash: "scrypt:salt:hash",
      },
    });
    const workspace = await db.prisma.workspace.create({
      data: { name: "Equipe Pauta", slug: "equipe-pauta" },
    });
    await db.prisma.membership.createMany({
      data: [
        { workspaceId: workspace.id, userId: owner.id, role: "owner" },
        { workspaceId: workspace.id, userId: member.id, role: "member" },
      ],
    });

    const meetingId = createLocalId();
    const segId = createLocalId();
    const gapId = createLocalId();
    const summaryId = createLocalId();
    const decisionId = createLocalId();
    const actionItemId = createLocalId();

    await db.prisma.meeting.create({
      data: {
        id: meetingId,
        workspaceId: workspace.id,
        ownerId: owner.id,
        title: "Alinhamento Técnico",
        type: "technical",
        visibility: "shared",
        status: "ready",
        startedAt: new Date("2026-12-06T14:00:00.000Z"),
        durationMs: 60_000,
        shares: {
          create: { userId: member.id, grantedById: owner.id },
        },
        segments: {
          create: {
            id: segId,
            startMs: 1_000,
            endMs: 5_000,
            text: "Vamos entregar a Fatia 1 hoje.",
            source: "microphone",
            final: true,
          },
        },
        gaps: {
          create: {
            id: gapId,
            kind: "network_drop",
            source: "system",
            startMs: 10_000,
            durationMs: 500,
            reason: "reconnect",
          },
        },
        note: {
          create: { content: "Nota importante", revision: 1 },
        },
        summaryVersions: {
          create: {
            id: summaryId,
            templateId: "technical",
            summary: "Resumo da reunião",
            openQuestionsJson: [],
            topicsJson: ["Fatia 1"],
            revision: 1,
            decisions: {
              create: {
                id: decisionId,
                meetingId,
                text: "Seguir com Prisma 7",
                segmentIdsJson: [segId],
                status: "confirmed",
              },
            },
            actionItems: {
              create: {
                id: actionItemId,
                meetingId,
                title: "Publicar PR",
                assignee: null,
                dueDate: null,
                segmentIdsJson: [segId],
                status: "pending_review",
              },
            },
          },
        },
      },
    });

    // Exclui em transação com advisory lock e grava tombstone mínima (INV-11)
    await db.prisma.$transaction(async (tx) => {
      await acquireMeetingAdvisoryLock(tx, meetingId);
      await tx.meeting.delete({ where: { id: meetingId } });
      await tx.deletedMeetingTombstone.create({ data: { meetingId } });
    });

    expect(await db.prisma.meeting.count()).toBe(0);
    expect(await db.prisma.meetingShare.count()).toBe(0);
    expect(await db.prisma.transcriptSegment.count()).toBe(0);
    expect(await db.prisma.captureGap.count()).toBe(0);
    expect(await db.prisma.note.count()).toBe(0);
    expect(await db.prisma.summaryVersion.count()).toBe(0);
    expect(await db.prisma.decision.count()).toBe(0);
    expect(await db.prisma.actionItem.count()).toBe(0);

    const tombstone = await db.prisma.deletedMeetingTombstone.findUnique({
      where: { meetingId },
    });
    expect(tombstone).not.toBeNull();
    expect(Object.keys(tombstone ?? {}).sort()).toEqual(["deletedAt", "meetingId"]);
  });

  it("impõe unicidade case-insensitive de e-mail, constraints CHECK (INV-02/INV-06) e lock de workspace", async () => {
    const user = await db.prisma.user.create({
      data: {
        email: "dev@example.com",
        name: "Dev",
        passwordHash: "scrypt:salt:hash",
      },
    });

    await expect(
      db.prisma.user.create({
        data: {
          email: "DEV@EXAMPLE.COM",
          name: "Duplicate",
          passwordHash: "scrypt:salt:hash",
        },
      }),
    ).rejects.toThrow();

    const workspace = await db.prisma.workspace.create({
      data: { name: "WS Lock", slug: "ws-lock" },
    });

    const locked = await db.prisma.$transaction(async (tx) =>
      acquireWorkspaceRowLock(tx, workspace.id),
    );
    expect(locked).toBe(true);

    const missingLock = await db.prisma.$transaction(async (tx) =>
      acquireWorkspaceRowLock(tx, "00000000-0000-0000-0000-000000000000"),
    );
    expect(missingLock).toBe(false);

    // Status inválido bloqueado por CHECK constraint (INV-06)
    await expect(
      db.prisma.meeting.create({
        data: {
          id: createLocalId(),
          workspaceId: workspace.id,
          ownerId: user.id,
          title: "Inválida",
          status: "invalid_status",
          startedAt: new Date(),
        },
      }),
    ).rejects.toThrow();

    // Segmento com startMs > endMs bloqueado por CHECK constraint (INV-02)
    const validMeetingId = createLocalId();
    await db.prisma.meeting.create({
      data: {
        id: validMeetingId,
        workspaceId: workspace.id,
        ownerId: user.id,
        title: "Válida",
        status: "transcribed",
        startedAt: new Date(),
      },
    });

    await expect(
      db.prisma.transcriptSegment.create({
        data: {
          id: createLocalId(),
          meetingId: validMeetingId,
          startMs: 5_000,
          endMs: 2_000,
          text: "Timestamps invertidos",
          source: "microphone",
        },
      }),
    ).rejects.toThrow();
  });
});
