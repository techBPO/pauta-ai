import { createLocalId } from "@pauta/shared";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceRowLock,
  assertDisposableDatabaseUrl,
  createDatabaseClient,
  type DatabaseHandle,
  normalizeEmail,
} from "./index.ts";

const databaseUrl = process.env.DATABASE_URL?.trim();
// Garante que mesmo invocando `test:integration` diretamente fora de `pnpm verify`,
// o TRUNCATE CASCADE nunca rode em banco remoto/real (AGENTS.md).
assertDisposableDatabaseUrl(databaseUrl, "DATABASE_URL");

describe("@pauta/database (PostgreSQL integration)", () => {
  let db: DatabaseHandle;

  beforeAll(() => {
    db = createDatabaseClient(databaseUrl ?? "");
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
                text: "Seguir com Prisma 7",
                segmentIdsJson: [segId],
                status: "confirmed",
              },
            },
            actionItems: {
              create: {
                id: actionItemId,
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

  it("segment_embeddings: pgvector 384d, PK (segmento, versão do modelo), sem cópia de texto e cascata na exclusão da reunião", async () => {
    const extension = await db.prisma.$queryRaw<Array<{ extname: string }>>`
      SELECT extname FROM pg_extension WHERE extname = 'vector'
    `;
    expect(extension).toEqual([{ extname: "vector" }]);

    // A relação vetorial guarda só vínculo, versão, vetor e hash: nunca texto ou título.
    const columns = await db.prisma.$queryRaw<Array<{ column_name: string; type: string }>>`
      SELECT a.attname AS column_name, format_type(a.atttypid, a.atttypmod) AS type
      FROM pg_attribute a
      WHERE a.attrelid = 'segment_embeddings'::regclass AND a.attnum > 0 AND NOT a.attisdropped
      ORDER BY a.attnum
    `;
    expect(columns).toEqual([
      { column_name: "segment_id", type: "text" },
      { column_name: "model_version", type: "text" },
      { column_name: "embedding", type: "vector(384)" },
      { column_name: "content_sha256", type: "text" },
      { column_name: "created_at", type: "timestamp(3) without time zone" },
      { column_name: "updated_at", type: "timestamp(3) without time zone" },
    ]);
    const pk = await db.prisma.$queryRaw<Array<{ def: string }>>`
      SELECT pg_get_constraintdef(oid) AS def FROM pg_constraint
      WHERE conrelid = 'segment_embeddings'::regclass AND contype = 'p'
    `;
    expect(pk).toEqual([{ def: "PRIMARY KEY (segment_id, model_version)" }]);
    // Busca exata: nenhum índice aproximado (HNSW/IVFFlat) sem benchmark.
    const indexes = await db.prisma.$queryRaw<Array<{ indexdef: string }>>`
      SELECT indexdef FROM pg_indexes WHERE tablename = 'segment_embeddings'
    `;
    expect(indexes.map((i) => i.indexdef).join("\n")).not.toMatch(/hnsw|ivfflat|gin/i);

    const owner = await db.prisma.user.create({
      data: { email: "vetor@example.com", name: "Vetor", passwordHash: "scrypt:salt:hash" },
    });
    const workspace = await db.prisma.workspace.create({
      data: { name: "WS Vetor", slug: "ws-vetor" },
    });
    await db.prisma.membership.create({
      data: { workspaceId: workspace.id, userId: owner.id, role: "owner" },
    });
    const meetingId = createLocalId();
    await db.prisma.meeting.create({
      data: {
        id: meetingId,
        workspaceId: workspace.id,
        ownerId: owner.id,
        title: "Vetores",
        status: "transcribed",
        startedAt: new Date("2026-12-07T10:00:00.000Z"),
        segments: {
          create: {
            id: "seg-vetor",
            startMs: 0,
            endMs: 1_000,
            text: "Texto sintético.",
            source: "microphone",
          },
        },
      },
    });

    const unit = `[${Array.from({ length: 384 }, (_, i) => (i === 0 ? 1 : 0)).join(",")}]`;
    const sha = "a".repeat(64);
    const insert = (segmentId: string, modelVersion: string, vector: string, hash = sha) =>
      db.prisma.$executeRaw`
        INSERT INTO segment_embeddings (segment_id, model_version, embedding, content_sha256)
        VALUES (${segmentId}, ${modelVersion}, ${vector}::vector, ${hash})
      `;

    expect(await insert("seg-vetor", "modelo-a", unit)).toBe(1);
    // Mesmo segmento em outra versão de modelo convive; mesma versão duplicada é rejeitada.
    expect(await insert("seg-vetor", "modelo-b", unit)).toBe(1);
    await expect(insert("seg-vetor", "modelo-a", unit)).rejects.toThrow();
    // Dimensão diferente de 384, versão vazia, hash malformado e segmento inexistente.
    await expect(insert("seg-vetor", "modelo-c", "[1,0,0]")).rejects.toThrow();
    await expect(insert("seg-vetor", "", unit)).rejects.toThrow();
    await expect(insert("seg-vetor", "modelo-d", unit, "nao-hex")).rejects.toThrow();
    await expect(insert("seg-inexistente", "modelo-a", unit)).rejects.toThrow();

    const count = async () =>
      (
        await db.prisma.$queryRaw<Array<{ n: number }>>`
          SELECT count(*)::int AS n FROM segment_embeddings
        `
      )[0]?.n;
    expect(await count()).toBe(2);

    await db.prisma.$transaction(async (tx) => {
      await acquireMeetingAdvisoryLock(tx, meetingId);
      await tx.meeting.delete({ where: { id: meetingId } });
    });
    expect(await count()).toBe(0);
  });

  it("impõe FK composta (summary_version_id, meeting_id), coerência status/failed_stage (INV-06), INV-02 e UUID nativo", async () => {
    const user = await db.prisma.user.create({
      data: {
        email: "dev@example.com",
        name: "Dev",
        passwordHash: "scrypt:salt:hash",
      },
    });

    // Unicidade case-insensitive de e-mail
    await expect(
      db.prisma.user.create({
        data: {
          email: "DEV@EXAMPLE.COM",
          name: "Duplicate",
          passwordHash: "scrypt:salt:hash",
        },
      }),
    ).rejects.toThrow();

    // Tipo nativo UUID rejeita familyId inválido
    await expect(
      db.prisma.authSession.create({
        data: {
          userId: user.id,
          refreshTokenHash: "sha256-hash",
          familyId: "not-a-uuid",
          expiresAt: new Date(Date.now() + 60_000),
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

    // INV-06: status inválido, failed sem failedStage e status não-failed com failedStage são rejeitados
    await expect(
      db.prisma.meeting.create({
        data: {
          id: createLocalId(),
          workspaceId: workspace.id,
          ownerId: user.id,
          title: "Status inválido",
          status: "invalid_status",
          startedAt: new Date(),
        },
      }),
    ).rejects.toThrow();

    await expect(
      db.prisma.meeting.create({
        data: {
          id: createLocalId(),
          workspaceId: workspace.id,
          ownerId: user.id,
          title: "Falha sem etapa",
          status: "failed",
          failedStage: null,
          startedAt: new Date(),
        },
      }),
    ).rejects.toThrow();

    await expect(
      db.prisma.meeting.create({
        data: {
          id: createLocalId(),
          workspaceId: workspace.id,
          ownerId: user.id,
          title: "Transcrita com etapa de falha",
          status: "transcribed",
          failedStage: "capture",
          startedAt: new Date(),
        },
      }),
    ).rejects.toThrow();

    // Combinação coerente de falha é aceita
    const failedMeeting = await db.prisma.meeting.create({
      data: {
        id: createLocalId(),
        workspaceId: workspace.id,
        ownerId: user.id,
        title: "Falha coerente",
        status: "failed",
        failedStage: "ai_processing",
        startedAt: new Date(),
      },
    });
    expect(failedMeeting.failedStage).toBe("ai_processing");

    // FK composta impede Decision/ActionItem cruzar summaryVersion de A com meetingId de B
    const meetingA = await db.prisma.meeting.create({
      data: {
        id: createLocalId(),
        workspaceId: workspace.id,
        ownerId: user.id,
        title: "Reunião A",
        status: "ready",
        startedAt: new Date(),
      },
    });
    const meetingB = await db.prisma.meeting.create({
      data: {
        id: createLocalId(),
        workspaceId: workspace.id,
        ownerId: user.id,
        title: "Reunião B",
        status: "transcribed",
        startedAt: new Date(),
      },
    });
    const summaryA = await db.prisma.summaryVersion.create({
      data: {
        id: createLocalId(),
        meetingId: meetingA.id,
        templateId: "technical",
        summary: "Resumo de A",
        openQuestionsJson: [],
        topicsJson: [],
      },
    });

    await expect(
      db.prisma.decision.create({
        data: {
          id: createLocalId(),
          summaryVersionId: summaryA.id,
          meetingId: meetingB.id,
          text: "Decisão cruzada inválida",
          segmentIdsJson: [],
        },
      }),
    ).rejects.toThrow();

    await expect(
      db.prisma.actionItem.create({
        data: {
          id: createLocalId(),
          summaryVersionId: summaryA.id,
          meetingId: meetingB.id,
          title: "Tarefa cruzada inválida",
          segmentIdsJson: [],
        },
      }),
    ).rejects.toThrow();

    // INV-02: segmento com startMs > endMs rejeitado por CHECK constraint
    await expect(
      db.prisma.transcriptSegment.create({
        data: {
          id: createLocalId(),
          meetingId: meetingA.id,
          startMs: 5_000,
          endMs: 2_000,
          text: "Timestamps invertidos",
          source: "microphone",
        },
      }),
    ).rejects.toThrow();
  });
});
