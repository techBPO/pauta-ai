import {
  assertDisposableDatabaseUrl,
  createDatabaseClient,
  type DatabaseHandle,
} from "@pauta/database";
import { createLocalId } from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ApiConfig } from "../config.ts";
import { buildServer } from "../server.ts";

const databaseUrl = process.env.DATABASE_URL?.trim();
assertDisposableDatabaseUrl(databaseUrl, "DATABASE_URL");

const TEST_CONFIG: ApiConfig = {
  databaseUrl: databaseUrl ?? "",
  authSecret: "pauta-test-auth-secret-minimum-32-bytes-long-0002",
  host: "127.0.0.1",
  port: 0,
  accessTokenTtlSec: 900,
  refreshTokenTtlSec: 3600,
  refreshGraceWindowSec: 15,
};

describe("@pauta/api (PostgreSQL integration — meetings sync, sharing & deletion)", () => {
  let db: DatabaseHandle;
  let app: FastifyInstance;
  let logLines: string[];

  beforeAll(async () => {
    db = createDatabaseClient(TEST_CONFIG.databaseUrl);
    logLines = [];
    app = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      logSink: (line) => logLines.push(line),
    });
    await app.ready();
  });

  beforeEach(async () => {
    logLines.length = 0;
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
    await app.close();
    await db.disconnect();
  });

  async function setupUser(email: string, name: string) {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/register",
      payload: { email, name, password: "SenhaForteMeetings!2026" },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      user: { id: string; email: string; name: string };
      accessToken: string;
    };
  }

  it("isolamento INV-07 (admin não lê private, ex-membro recebe 404, viewer 403) e paginação determinística", async () => {
    const owner = await setupUser("owner@example.com", "Owner");
    const member = await setupUser("member@example.com", "Member");
    const viewer = await setupUser("viewer@example.com", "Viewer");
    const outsider = await setupUser("outsider@example.com", "Outsider");

    const wsRes = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { name: "WS Principal", slug: "ws-principal" },
    });
    const workspaceId = wsRes.json().workspace.id as string;

    const wsOtherRes = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { authorization: `Bearer ${outsider.accessToken}` },
      payload: { name: "WS Outro", slug: "ws-outro" },
    });
    const otherWorkspaceId = wsOtherRes.json().workspace.id as string;

    for (const [email, role] of [
      ["member@example.com", "member"],
      ["viewer@example.com", "viewer"],
    ] as const) {
      const add = await app.inject({
        method: "POST",
        url: `/v1/workspaces/${workspaceId}/members`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: { email, role },
      });
      expect(add.statusCode).toBe(201);
    }

    // Viewer NÃO pode criar reunião (403)
    const viewerCreate = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${createLocalId()}`,
      headers: { authorization: `Bearer ${viewer.accessToken}` },
      payload: {
        workspaceId,
        title: "Tentativa viewer",
        status: "transcribed",
        startedAt: "2026-12-06T10:00:00.000Z",
      },
    });
    expect(viewerCreate.statusCode).toBe(403);

    // Member cria 3 reuniões: 1 private, 1 shared com viewer, 1 workspace
    const mPrivateId = createLocalId();
    const mSharedId = createLocalId();
    const mWorkspaceId = createLocalId();

    for (const [id, title, startedAt, visibility] of [
      [mPrivateId, "Privada do Member", "2026-12-06T10:00:00.000Z", "private"],
      [mSharedId, "Compartilhada com Viewer", "2026-12-06T11:00:00.000Z", "private"],
      [mWorkspaceId, "Aberta Workspace", "2026-12-06T12:00:00.000Z", "workspace"],
    ] as const) {
      const putRes = await app.inject({
        method: "PUT",
        url: `/v1/meetings/${id}`,
        headers: { authorization: `Bearer ${member.accessToken}` },
        payload: {
          workspaceId,
          title,
          visibility,
          status: "transcribed",
          startedAt,
        },
      });
      expect(putRes.statusCode).toBe(201);
    }

    // Compartilha mSharedId apenas com viewer (rejeita outsider de outro workspace com 400!)
    const badShare = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mSharedId}/sharing`,
      headers: { authorization: `Bearer ${member.accessToken}` },
      payload: { visibility: "shared", sharedWithUserIds: [outsider.user.id], baseRevision: 1 },
    });
    expect(badShare.statusCode).toBe(400);

    const goodShare = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mSharedId}/sharing`,
      headers: { authorization: `Bearer ${member.accessToken}` },
      payload: { visibility: "shared", sharedWithUserIds: [viewer.user.id], baseRevision: 1 },
    });
    expect(goodShare.statusCode).toBe(200);
    expect(goodShare.json().syncRevision).toBe(2);

    // INV-07: Owner do workspace NÃO lê nem lista mPrivateId nem mSharedId (ambas -> 404!)
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings/${mPrivateId}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings/${mSharedId}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);

    const ownerList = await app.inject({
      method: "GET",
      url: `/v1/meetings?workspaceId=${workspaceId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    expect(ownerList.statusCode).toBe(200);
    expect(ownerList.json().items.map((m: { id: string }) => m.id)).toEqual([mWorkspaceId]);

    // Viewer lê mWorkspaceId e mSharedId, mas recebe 404 em mPrivateId e 403 ao editar mSharedId
    const viewerList = await app.inject({
      method: "GET",
      url: `/v1/meetings?workspaceId=${workspaceId}`,
      headers: { authorization: `Bearer ${viewer.accessToken}` },
    });
    expect(viewerList.json().items.map((m: { id: string }) => m.id)).toEqual([
      mWorkspaceId,
      mSharedId,
    ]);

    const viewerEditShared = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mSharedId}`,
      headers: { authorization: `Bearer ${viewer.accessToken}` },
      payload: {
        workspaceId,
        title: "Hack",
        status: "transcribed",
        startedAt: "2026-12-06T11:00:00.000Z",
        baseRevision: 2,
      },
    });
    expect(viewerEditShared.statusCode).toBe(403);

    // Outsider tentando sobrescrever mWorkspaceId informando outro workspaceId recebe 404
    const crossTenantPut = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mWorkspaceId}`,
      headers: { authorization: `Bearer ${outsider.accessToken}` },
      payload: {
        workspaceId: otherWorkspaceId,
        title: "Sequestro",
        status: "transcribed",
        startedAt: "2026-12-06T12:00:00.000Z",
      },
    });
    expect(crossTenantPut.statusCode).toBe(404);

    // Paginação determinística por cursor (limit=2 sobre 3 reuniões do member -> 2 + 1)
    const page1 = await app.inject({
      method: "GET",
      url: `/v1/meetings?workspaceId=${workspaceId}&limit=2`,
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    expect(page1.statusCode).toBe(200);
    expect(page1.json().items.map((m: { id: string }) => m.id)).toEqual([mWorkspaceId, mSharedId]);
    expect(page1.json().nextCursor).toBeTruthy();

    const page2 = await app.inject({
      method: "GET",
      url: `/v1/meetings?workspaceId=${workspaceId}&limit=2&cursor=${encodeURIComponent(page1.json().nextCursor)}`,
      headers: { authorization: `Bearer ${member.accessToken}` },
    });
    expect(page2.statusCode).toBe(200);
    expect(page2.json().items.map((m: { id: string }) => m.id)).toEqual([mPrivateId]);
    expect(page2.json().nextCursor).toBeNull();

    // Remove member do workspace -> mesmo com accessToken válido, member recebe 404 em mWorkspaceId!
    const removeMember = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/members/${member.user.id}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    expect(removeMember.statusCode).toBe(204);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings/${mWorkspaceId}`,
          headers: { authorization: `Bearer ${member.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mWorkspaceId}/notes`,
          headers: { authorization: `Bearer ${member.accessToken}` },
          payload: { content: "Ex-membro tentando editar" },
        })
      ).statusCode,
    ).toBe(404);
  });

  it("idempotência (INV-15), revisão otimista 409, validação INV-05 no resumo e zero vazamento em logs (INV-12)", async () => {
    const owner = await setupUser("sync@example.com", "Sync Owner");
    const wsRes = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { name: "WS Sync", slug: "ws-sync" },
    });
    const workspaceId = wsRes.json().workspace.id as string;

    const meetingId = createLocalId();
    const initialPayload = {
      workspaceId,
      title: "Sprint Planning",
      type: "technical",
      status: "transcribed",
      startedAt: "2026-12-06T14:00:00.000Z",
      durationMs: 120_000,
    };

    // Criação + retry idempotente
    const c1 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: initialPayload,
    });
    expect(c1.statusCode).toBe(201);
    expect(c1.json().meeting.syncRevision).toBe(1);

    const c2 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: initialPayload,
    });
    expect(c2.statusCode).toBe(200);
    expect(c2.json().meeting.syncRevision).toBe(1);

    // Atualização rev 1 -> 2, retry de resposta perdida com baseRevision=1 e mesmo payload -> 200 idempotente,
    // mas snapshot obsoleto divergente com baseRevision=1 -> 409 stale_revision!
    const u1 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { ...initialPayload, title: "Sprint Planning Atualizada", baseRevision: 1 },
    });
    expect(u1.statusCode).toBe(200);
    expect(u1.json().meeting.syncRevision).toBe(2);

    const u1Retry = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { ...initialPayload, title: "Sprint Planning Atualizada", baseRevision: 1 },
    });
    expect(u1Retry.statusCode).toBe(200);
    expect(u1Retry.json().meeting.syncRevision).toBe(2);

    const staleConflict = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { ...initialPayload, title: "Snapshot Antigo", baseRevision: 1 },
    });
    expect(staleConflict.statusCode).toBe(409);
    expect(staleConflict.json().error.code).toBe("stale_revision");
    expect(staleConflict.json().error.details.currentRevision).toBe(2);

    // Segmentos aditivos idempotentes + rejeição INV-02
    const segId = createLocalId();
    const secretTranscript = "SEGREDOS_CONFIDENCIAIS_DA_TRANSCRICAO_991";
    const segBad = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        segments: [
          { id: segId, startMs: 5_000, endMs: 1_000, text: "invertido", source: "microphone" },
        ],
      },
    });
    expect(segBad.statusCode).toBe(400);

    const segPayload = {
      segments: [
        { id: segId, startMs: 1_000, endMs: 5_000, text: secretTranscript, source: "microphone" },
      ],
      gaps: [
        {
          id: createLocalId(),
          kind: "network_drop",
          source: "system",
          startMs: 6_000,
          durationMs: 250,
          reason: "ws_drop",
        },
      ],
    };
    const seg1 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: segPayload,
    });
    expect(seg1.statusCode).toBe(200);
    expect(seg1.json()).toEqual({ segmentCount: 1, gapCount: 1 });

    // Reenvio dos mesmos segmentos não duplica
    const seg2 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: segPayload,
    });
    expect(seg2.statusCode).toBe(200);
    expect(seg2.json()).toEqual({ segmentCount: 1, gapCount: 1 });

    // Notas com revisão otimista
    const secretNote = "ANOTACAO_MANUAL_PRIVADA_882";
    const n1 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/notes`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { content: secretNote },
    });
    expect(n1.statusCode).toBe(200);
    expect(n1.json().note.revision).toBe(1);

    const n2 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/notes`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { content: `${secretNote} v2`, baseRevision: 1 },
    });
    expect(n2.statusCode).toBe(200);
    expect(n2.json().note.revision).toBe(2);

    const nStale = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/notes`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { content: "Nota antiga sobrescrevendo", baseRevision: 1 },
    });
    expect(nStale.statusCode).toBe(409);

    // Resumo validado via @pauta/ai-engine (INV-05): rejeita segmentId inventado e data 2026-02-30
    const summaryVersionId = createLocalId();
    const decId = createLocalId();
    const actId = createLocalId();
    const secretSummary = "RESUMO_ESTRUTURADO_CONFIDENCIAL_773";

    const badSummarySeg = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/summary`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        summaryVersionId,
        templateId: "technical",
        summary: secretSummary,
        decisions: [
          { id: decId, text: "Decisão", segmentIds: ["seg-inventado"], status: "pending_review" },
        ],
        actionItems: [],
        openQuestions: [],
        topics: [],
      },
    });
    expect(badSummarySeg.statusCode).toBe(400);

    const badSummaryDate = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/summary`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        summaryVersionId,
        templateId: "technical",
        summary: secretSummary,
        decisions: [],
        actionItems: [
          {
            id: actId,
            title: "Tarefa com data falsa",
            assignee: null,
            dueDate: "2026-02-30",
            segmentIds: [segId],
            status: "pending_review",
          },
        ],
        openQuestions: [],
        topics: [],
      },
    });
    expect(badSummaryDate.statusCode).toBe(400);

    const validSummaryPayload = {
      summaryVersionId,
      templateId: "technical",
      summary: secretSummary,
      decisions: [{ id: decId, text: "Aprovar PR", segmentIds: [segId], status: "pending_review" }],
      actionItems: [
        {
          id: actId,
          title: "Subir release",
          assignee: null,
          dueDate: "2026-12-20",
          segmentIds: [segId],
          status: "pending_review",
        },
      ],
      openQuestions: ["Precisa de benchmark?"],
      topics: ["Release"],
    };

    const s1 = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/summary`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: validSummaryPayload,
    });
    expect(s1.statusCode).toBe(201);
    expect(s1.json().summary.revision).toBe(1);

    // Retry idempotente do mesmo summaryVersionId não duplica SummaryVersion!
    const sRetry = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/summary`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: validSummaryPayload,
    });
    expect(sRetry.statusCode).toBe(200);
    expect(await db.prisma.summaryVersion.count({ where: { meetingId } })).toBe(1);

    // Confirma decisão (rev 1 -> 2), depois snapshot obsoleto (baseRevision=1) recebe 409
    const sConfirm = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/summary`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        ...validSummaryPayload,
        decisions: [{ id: decId, text: "Aprovar PR", segmentIds: [segId], status: "confirmed" }],
        baseRevision: 1,
      },
    });
    expect(sConfirm.statusCode).toBe(200);
    expect(sConfirm.json().summary.revision).toBe(2);

    const sStale = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/summary`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        ...validSummaryPayload,
        decisions: [{ id: decId, text: "Aprovar PR", segmentIds: [segId], status: "dismissed" }],
        baseRevision: 1,
      },
    });
    expect(sStale.statusCode).toBe(409);

    // INV-12: transcrição, nota e resumo nunca aparecem nos logs da API
    const allLogs = logLines.join("\n");
    expect(allLogs).not.toContain(secretTranscript);
    expect(allLogs).not.toContain(secretNote);
    expect(allLogs).not.toContain(secretSummary);
  });

  it("exclusão em cascata (INV-11), proteção 410 pós-DELETE e corrida concorrente PUT vs DELETE sem ressurreição", async () => {
    const owner = await setupUser("delete@example.com", "Delete Owner");
    const wsRes = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { name: "WS Delete", slug: "ws-delete" },
    });
    const workspaceId = wsRes.json().workspace.id as string;

    const meetingId = createLocalId();
    await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        workspaceId,
        title: "Para excluir",
        status: "transcribed",
        startedAt: "2026-12-06T15:00:00.000Z",
      },
    });
    await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/notes`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: { content: "Nota que deve sumir" },
    });

    const del = await app.inject({
      method: "DELETE",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    expect(del.statusCode).toBe(204);

    // GET retorna 404; retries de PUT/notes/segments retornam 410 Gone e nunca recriam!
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings/${meetingId}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);

    const resurrectPut = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        workspaceId,
        title: "Tentativa de ressurreição",
        status: "transcribed",
        startedAt: "2026-12-06T15:00:00.000Z",
      },
    });
    expect(resurrectPut.statusCode).toBe(410);
    expect(resurrectPut.json().error.code).toBe("meeting_deleted");
    expect(await db.prisma.meeting.findUnique({ where: { id: meetingId } })).toBeNull();
    expect(await db.prisma.note.count({ where: { meetingId } })).toBe(0);

    // Corrida concorrente PUT vs DELETE sob pg_advisory_xact_lock: após DELETE concluir, nunca ressuscita!
    for (let i = 0; i < 5; i++) {
      const raceId = createLocalId();
      const createRes = await app.inject({
        method: "PUT",
        url: `/v1/meetings/${raceId}`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: {
          workspaceId,
          title: `Race ${i}`,
          status: "transcribed",
          startedAt: "2026-12-06T16:00:00.000Z",
        },
      });
      expect(createRes.statusCode).toBe(201);

      const [putRace, delRace] = await Promise.all([
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${raceId}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            workspaceId,
            title: `Race ${i} updated`,
            status: "transcribed",
            startedAt: "2026-12-06T16:00:00.000Z",
            baseRevision: 1,
          },
        }),
        app.inject({
          method: "DELETE",
          url: `/v1/meetings/${raceId}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        }),
      ]);

      expect(delRace.statusCode).toBe(204);
      // Ou PUT executou antes (200) e DELETE apagou em seguida, ou DELETE executou antes e PUT recebeu 410!
      expect([200, 410]).toContain(putRace.statusCode);
      expect(await db.prisma.meeting.findUnique({ where: { id: raceId } })).toBeNull();
      expect(
        await db.prisma.deletedMeetingTombstone.findUnique({ where: { meetingId: raceId } }),
      ).not.toBeNull();
    }
  });
});
