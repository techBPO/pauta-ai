import {
  assertDisposableDatabaseUrl,
  createDatabaseClient,
  type DatabaseHandle,
} from "@pauta/database";
import { createLocalId } from "@pauta/shared";
import fc from "fast-check";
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

  async function setupSummaryWriter(email: string, slug: string) {
    const owner = await setupUser(email, "Autor do resumo");
    const headers = { authorization: `Bearer ${owner.accessToken}` };
    const workspace = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers,
      payload: { name: "Workspace de automações", slug },
    });
    expect(workspace.statusCode).toBe(201);
    const workspaceId: string = workspace.json().workspace.id;

    return async () => {
      const meetingId = createLocalId();
      const meetingUrl = `/v1/meetings/${meetingId}`;
      const meeting = await app.inject({
        method: "PUT",
        url: meetingUrl,
        headers,
        payload: {
          workspaceId,
          title: "Reunião sintética",
          status: "transcribed",
          startedAt: "2026-12-07T12:00:00.000Z",
        },
      });
      expect(meeting.statusCode).toBe(201);
      return { headers, meetingUrl };
    };
  }

  function readSummaryEvents(summaryVersionId: string) {
    return db.prisma.$queryRaw<Array<{ event: Record<string, unknown> }>>`
      SELECT to_jsonb(event) AS event
      FROM automation_outbox_events AS event
      WHERE summary_version_id = ${summaryVersionId}
      ORDER BY summary_revision
    `;
  }

  it("registra um evento por revisão de resumo, inclusive sob reenvios simultâneos", async () => {
    const createMeeting = await setupSummaryWriter("outbox@example.com", "outbox-test");
    const outsider = await setupUser("outside-outbox@example.com", "Outro workspace");

    await fc.assert(
      fc.asyncProperty(
        fc.array(fc.integer({ min: 1, max: 4 }), { minLength: 1, maxLength: 4 }),
        async (copiesPerRevision) => {
          const { headers, meetingUrl } = await createMeeting();
          const summaryVersionId = createLocalId();
          const payload = {
            summaryVersionId,
            templateId: "technical",
            summary: "Resumo privado sintético",
            decisions: [],
            actionItems: [],
            openQuestions: [],
            topics: [],
          };
          const denied = await app.inject({
            method: "PUT",
            url: `${meetingUrl}/summary`,
            headers: { authorization: `Bearer ${outsider.accessToken}` },
            payload,
          });
          expect(denied.statusCode).toBe(404);
          expect(await readSummaryEvents(summaryVersionId)).toEqual([]);

          for (const [index, copies] of copiesPerRevision.entries()) {
            const responses = await Promise.all(
              Array.from({ length: copies }, () =>
                app.inject({
                  method: "PUT",
                  url: `${meetingUrl}/summary`,
                  headers,
                  payload: {
                    ...payload,
                    summary: `${payload.summary} ${index}`,
                    baseRevision: index === 0 ? undefined : index,
                  },
                }),
              ),
            );
            expect(responses.map((response) => response.statusCode).sort()).toEqual([
              ...Array<number>(index === 0 ? copies - 1 : copies).fill(200),
              ...(index === 0 ? [201] : []),
            ]);
          }

          expect(await readSummaryEvents(summaryVersionId)).toEqual(
            copiesPerRevision.map((_, index) => ({
              event: {
                id: expect.any(String),
                event_type: "meeting.processed",
                summary_version_id: summaryVersionId,
                summary_revision: index + 1,
                created_at: expect.any(String),
                next_queue_at: expect.any(String),
                processed_at: null,
              },
            })),
          );
          const removed = await app.inject({ method: "DELETE", url: meetingUrl, headers });
          expect(removed.statusCode).toBe(204);
          expect(await readSummaryEvents(summaryVersionId)).toEqual([]);
        },
      ),
      { numRuns: 12, examples: [[[4, 4]]] },
    );
  }, 15_000);

  it("desfaz a alteração do resumo quando o banco recusa o evento da mesma revisão", async () => {
    const createMeeting = await setupSummaryWriter("rollback@example.com", "outbox-rollback");
    const { headers, meetingUrl } = await createMeeting();
    const summaryVersionId = createLocalId();
    const payload = {
      summaryVersionId,
      templateId: "technical",
      summary: "Resumo anterior",
      decisions: [],
      actionItems: [],
      openQuestions: [],
      topics: [],
    };
    const first = await app.inject({
      method: "PUT",
      url: `${meetingUrl}/summary`,
      headers,
      payload,
    });
    expect(first.statusCode).toBe(201);

    await db.prisma.$executeRaw`
      ALTER TABLE automation_outbox_events ADD CONSTRAINT reject_outbox_edit
      CHECK (summary_revision = 1)
    `;
    try {
      const response = await app.inject({
        method: "PUT",
        url: `${meetingUrl}/summary`,
        headers,
        payload: { ...payload, baseRevision: 1, summary: "Edição que deve ser desfeita" },
      });
      expect(response.statusCode).toBe(500);
      const detail = await app.inject({ method: "GET", url: meetingUrl, headers });
      expect(detail.statusCode).toBe(200);
      expect(detail.json().latestSummary).toMatchObject({ summary: payload.summary, revision: 1 });
      expect(await readSummaryEvents(summaryVersionId)).toHaveLength(1);
    } finally {
      await db.prisma.$executeRaw`
        ALTER TABLE automation_outbox_events DROP CONSTRAINT reject_outbox_edit
      `;
    }
  });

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

  it("tombstone 410 só para o autor ativo; terceiro do mesmo workspace, outro tenant e ex-membro recebem 404 em todas as rotas", async () => {
    const alice = await setupUser("tomb-alice@example.com", "Alice");
    const bob = await setupUser("tomb-bob@example.com", "Bob Admin");
    const eve = await setupUser("tomb-eve@example.com", "Eve Outsider");

    const ws1 = (
      await app.inject({
        method: "POST",
        url: "/v1/workspaces",
        headers: { authorization: `Bearer ${alice.accessToken}` },
        payload: { name: "WS Tomb 1", slug: "ws-tomb-1" },
      })
    ).json().workspace.id as string;

    const ws2 = (
      await app.inject({
        method: "POST",
        url: "/v1/workspaces",
        headers: { authorization: `Bearer ${eve.accessToken}` },
        payload: { name: "WS Tomb 2", slug: "ws-tomb-2" },
      })
    ).json().workspace.id as string;

    // Adiciona Bob como owner/admin em ws1 para poder testar terceiro do mesmo workspace e depois remover Alice.
    expect(
      (
        await app.inject({
          method: "POST",
          url: `/v1/workspaces/${ws1}/members`,
          headers: { authorization: `Bearer ${alice.accessToken}` },
          payload: { email: "tomb-bob@example.com", role: "owner" },
        })
      ).statusCode,
    ).toBe(201);

    const meetingId = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}`,
          headers: { authorization: `Bearer ${alice.accessToken}` },
          payload: {
            workspaceId: ws1,
            title: "Privada da Alice",
            visibility: "private",
            status: "transcribed",
            startedAt: "2026-12-06T17:00:00.000Z",
          },
        })
      ).statusCode,
    ).toBe(201);

    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/meetings/${meetingId}`,
          headers: { authorization: `Bearer ${alice.accessToken}` },
        })
      ).statusCode,
    ).toBe(204);

    const hitAllWriteRoutes = async (token: string, targetWorkspaceId: string) => {
      const results = await Promise.all([
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            workspaceId: targetWorkspaceId,
            title: "Retry",
            status: "transcribed",
            startedAt: "2026-12-06T17:00:00.000Z",
          },
        }),
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}/segments`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            segments: [
              { id: createLocalId(), startMs: 0, endMs: 500, text: "x", source: "microphone" },
            ],
          },
        }),
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}/notes`,
          headers: { authorization: `Bearer ${token}` },
          payload: { content: "x" },
        }),
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}/summary`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            summaryVersionId: createLocalId(),
            templateId: "general",
            summary: "x",
            decisions: [],
            actionItems: [],
            openQuestions: [],
            topics: [],
          },
        }),
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}/sharing`,
          headers: { authorization: `Bearer ${token}` },
          payload: { visibility: "workspace" },
        }),
      ]);
      return results.map((r) => r.statusCode);
    };

    // Alice (autora da exclusão, ainda membro ativo) recebe 410 em todas as 5 rotas mutadoras.
    expect(await hitAllWriteRoutes(alice.accessToken, ws1)).toEqual([410, 410, 410, 410, 410]);

    // Bob (owner do MESMO workspace, mas não autor da exclusão privada) recebe 404 em todas (nunca 410 nem recria!).
    expect(await hitAllWriteRoutes(bob.accessToken, ws1)).toEqual([404, 404, 404, 404, 404]);

    // Eve (owner de OUTRO workspace) recebe 404 em todas (nunca 410 nem recria!).
    expect(await hitAllWriteRoutes(eve.accessToken, ws2)).toEqual([404, 404, 404, 404, 404]);

    // Rebaixa Alice (autora da exclusão) para viewer: passa a receber 403 em todas as rotas mutadoras.
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/v1/workspaces/${ws1}/members/${alice.user.id}`,
          headers: { authorization: `Bearer ${bob.accessToken}` },
          payload: { role: "viewer" },
        })
      ).statusCode,
    ).toBe(200);
    expect(await hitAllWriteRoutes(alice.accessToken, ws1)).toEqual([403, 403, 403, 403, 403]);

    // Remove Alice do ws1: como ex-membro, passa a receber 404 em todas as rotas (nunca 410).
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/workspaces/${ws1}/members/${alice.user.id}`,
          headers: { authorization: `Bearer ${bob.accessToken}` },
        })
      ).statusCode,
    ).toBe(204);
    expect(await hitAllWriteRoutes(alice.accessToken, ws1)).toEqual([404, 404, 404, 404, 404]);

    // Tombstone nunca permitiu ressurreição.
    expect(await db.prisma.meeting.findUnique({ where: { id: meetingId } })).toBeNull();
  });

  it("matriz RBAC completa (dono rebaixado a viewer, órfãs, ex-membro), colisões/duplicatas, sharing 409, paginação empate e limites Int32", async () => {
    const owner = await setupUser("mat-owner@example.com", "Owner");
    const admin = await setupUser("mat-admin@example.com", "Admin");
    const member = await setupUser("mat-member@example.com", "Member");
    const peer = await setupUser("mat-peer@example.com", "Peer");

    const workspaceId = (
      await app.inject({
        method: "POST",
        url: "/v1/workspaces",
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: { name: "WS Matrix", slug: "ws-matrix" },
      })
    ).json().workspace.id as string;

    for (const [email, role] of [
      ["mat-admin@example.com", "admin"],
      ["mat-member@example.com", "member"],
      ["mat-peer@example.com", "member"],
    ] as const) {
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/workspaces/${workspaceId}/members`,
            headers: { authorization: `Bearer ${owner.accessToken}` },
            payload: { email, role },
          })
        ).statusCode,
      ).toBe(201);
    }

    // 1. Dono rebaixado a viewer: lê (200), falha escrita/sharing (403), mas ainda pode excluir (204).
    const mDemoted = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mDemoted}`,
          headers: { authorization: `Bearer ${member.accessToken}` },
          payload: {
            workspaceId,
            title: "Minha reunião",
            status: "transcribed",
            startedAt: "2026-12-06T18:00:00.000Z",
          },
        })
      ).statusCode,
    ).toBe(201);

    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/v1/workspaces/${workspaceId}/members/${member.user.id}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: { role: "viewer" },
        })
      ).statusCode,
    ).toBe(200);

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings/${mDemoted}`,
          headers: { authorization: `Bearer ${member.accessToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mDemoted}/notes`,
          headers: { authorization: `Bearer ${member.accessToken}` },
          payload: { content: "edit" },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mDemoted}/sharing`,
          headers: { authorization: `Bearer ${member.accessToken}` },
          payload: { visibility: "workspace", baseRevision: 1 },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/meetings/${mDemoted}`,
          headers: { authorization: `Bearer ${member.accessToken}` },
        })
      ).statusCode,
    ).toBe(204);

    // Restaura member para criar reuniões órfãs (workspace e shared apenas com peer).
    expect(
      (
        await app.inject({
          method: "PATCH",
          url: `/v1/workspaces/${workspaceId}/members/${member.user.id}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: { role: "member" },
        })
      ).statusCode,
    ).toBe(200);

    const mOrphanWs = createLocalId();
    const mOrphanSharedPeerOnly = createLocalId();
    await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mOrphanWs}`,
      headers: { authorization: `Bearer ${member.accessToken}` },
      payload: {
        workspaceId,
        title: "Órfã workspace",
        visibility: "workspace",
        status: "transcribed",
        startedAt: "2026-12-06T18:10:00.000Z",
      },
    });
    await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mOrphanSharedPeerOnly}`,
      headers: { authorization: `Bearer ${member.accessToken}` },
      payload: {
        workspaceId,
        title: "Órfã shared peer",
        visibility: "private",
        status: "transcribed",
        startedAt: "2026-12-06T18:11:00.000Z",
      },
    });
    const shareRes = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mOrphanSharedPeerOnly}/sharing`,
      headers: { authorization: `Bearer ${member.accessToken}` },
      payload: { visibility: "shared", sharedWithUserIds: [peer.user.id], baseRevision: 1 },
    });
    expect(shareRes.statusCode).toBe(200);
    // Sharing com baseRevision obsoleto -> 409 stale_revision.
    const staleShare = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mOrphanSharedPeerOnly}/sharing`,
      headers: { authorization: `Bearer ${member.accessToken}` },
      payload: { visibility: "workspace", baseRevision: 1 },
    });
    expect(staleShare.statusCode).toBe(409);
    expect(staleShare.json().error.code).toBe("stale_revision");

    // Remove member: mOrphanWs e mOrphanSharedPeerOnly continuam existindo como órfãs.
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/workspaces/${workspaceId}/members/${member.user.id}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(204);

    // Ex-membro recebe 404 em todas as rotas.
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings?workspaceId=${workspaceId}`,
          headers: { authorization: `Bearer ${member.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/meetings/${mOrphanWs}`,
          headers: { authorization: `Bearer ${member.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);

    // Admin recebe 403 para excluir órfã workspace (lê, mas não pode excluir); owner pode (204).
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/meetings/${mOrphanWs}`,
          headers: { authorization: `Bearer ${admin.accessToken}` },
        })
      ).statusCode,
    ).toBe(403);
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/meetings/${mOrphanWs}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(204);

    // Owner NÃO está em sharedWithUserIds da órfã shared -> precedência 404 (INV-07)!
    expect(
      (
        await app.inject({
          method: "DELETE",
          url: `/v1/meetings/${mOrphanSharedPeerOnly}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(404);

    // 2. Duplicatas no mesmo lote (400), divergência no mesmo ID (409), colisão entre reuniões (409 sem revelar "outra reunião") e overflow Int32 (400).
    const mA = createLocalId();
    const mB = createLocalId();
    const equalTime = "2026-12-06T19:00:00.000Z";
    for (const id of [mA, mB]) {
      expect(
        (
          await app.inject({
            method: "PUT",
            url: `/v1/meetings/${id}`,
            headers: { authorization: `Bearer ${owner.accessToken}` },
            payload: {
              workspaceId,
              title: `Reunião ${id}`,
              status: "transcribed",
              startedAt: equalTime,
            },
          })
        ).statusCode,
      ).toBe(201);
    }

    // Overflow PG Int32 rejeitado com 400 (nunca 500).
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mA}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            workspaceId,
            title: "Overflow",
            status: "transcribed",
            startedAt: equalTime,
            durationMs: 2_147_483_648,
            baseRevision: 1,
          },
        })
      ).statusCode,
    ).toBe(400);

    // Duplicata dentro do mesmo lote -> 400.
    const dupId = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mA}/segments`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            segments: [
              { id: dupId, startMs: 0, endMs: 500, text: "v1", source: "microphone" },
              { id: dupId, startMs: 0, endMs: 500, text: "v2", source: "microphone" },
            ],
          },
        })
      ).statusCode,
    ).toBe(400);

    // Persiste segmento em mA, depois diverge conteúdo no mesmo ID (409) e tenta usar mesmo ID em mB (409 genérico).
    const segA = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mA}/segments`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            segments: [{ id: segA, startMs: 0, endMs: 1000, text: "original", source: "system" }],
          },
        })
      ).statusCode,
    ).toBe(200);

    const divergentRes = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mA}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        segments: [{ id: segA, startMs: 0, endMs: 1000, text: "adulterado", source: "system" }],
      },
    });
    expect(divergentRes.statusCode).toBe(409);

    const foreignCollisionRes = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mB}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        segments: [{ id: segA, startMs: 0, endMs: 1000, text: "original", source: "system" }],
      },
    });
    expect(foreignCollisionRes.statusCode).toBe(409);
    // Mesma mensagem genérica, sem confirmar existência em outra reunião.
    expect(foreignCollisionRes.json().error.message).toBe(divergentRes.json().error.message);
    expect(foreignCollisionRes.json().error.message).not.toMatch(/outra reuni/i);

    // Duplicata no mesmo lote, divergência e colisão entre reuniões para gaps.
    const dupGapId = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mA}/segments`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            gaps: [
              {
                id: dupGapId,
                kind: "stream_drop",
                source: "microphone",
                startMs: 100,
                durationMs: 200,
                reason: "r1",
              },
              {
                id: dupGapId,
                kind: "stream_drop",
                source: "microphone",
                startMs: 100,
                durationMs: 300,
                reason: "r2",
              },
            ],
          },
        })
      ).statusCode,
    ).toBe(400);

    const gapA = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mA}/segments`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            gaps: [
              {
                id: gapA,
                kind: "network_drop",
                source: "system",
                startMs: 200,
                durationMs: 400,
                reason: "drop",
              },
            ],
          },
        })
      ).statusCode,
    ).toBe(200);

    const divergentGap = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mA}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        gaps: [
          {
            id: gapA,
            kind: "network_drop",
            source: "system",
            startMs: 200,
            durationMs: 999,
            reason: "changed",
          },
        ],
      },
    });
    expect(divergentGap.statusCode).toBe(409);

    const foreignGap = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${mB}/segments`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
      payload: {
        gaps: [
          {
            id: gapA,
            kind: "network_drop",
            source: "system",
            startMs: 200,
            durationMs: 400,
            reason: "drop",
          },
        ],
      },
    });
    expect(foreignGap.statusCode).toBe(409);
    expect(foreignGap.json().error.message).toBe(divergentGap.json().error.message);
    expect(foreignGap.json().error.message).not.toMatch(/outra reuni/i);

    // Colisão de summaryVersionId, decision.id e actionItem.id entre reuniões -> 409 uniforme sem vazar.
    const sumA = createLocalId();
    const decA = createLocalId();
    const actA = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mA}/summary`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            summaryVersionId: sumA,
            templateId: "general",
            summary: "Resumo A",
            decisions: [{ id: decA, text: "D1", segmentIds: [segA], status: "pending_review" }],
            actionItems: [
              {
                id: actA,
                title: "A1",
                assignee: null,
                dueDate: null,
                segmentIds: [segA],
                status: "pending_review",
              },
            ],
            openQuestions: [],
            topics: [],
          },
        })
      ).statusCode,
    ).toBe(201);

    const segB = createLocalId();
    expect(
      (
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${mB}/segments`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            segments: [{ id: segB, startMs: 0, endMs: 500, text: "seg B", source: "system" }],
          },
        })
      ).statusCode,
    ).toBe(200);

    for (const collisionPayload of [
      {
        summaryVersionId: sumA,
        templateId: "general",
        summary: "Resumo B",
        decisions: [],
        actionItems: [],
        openQuestions: [],
        topics: [],
      },
      {
        summaryVersionId: createLocalId(),
        templateId: "general",
        summary: "Resumo B",
        decisions: [{ id: decA, text: "D1", segmentIds: [segB], status: "pending_review" }],
        actionItems: [],
        openQuestions: [],
        topics: [],
      },
      {
        summaryVersionId: createLocalId(),
        templateId: "general",
        summary: "Resumo B",
        decisions: [],
        actionItems: [
          {
            id: actA,
            title: "A1",
            assignee: null,
            dueDate: null,
            segmentIds: [segB],
            status: "pending_review",
          },
        ],
        openQuestions: [],
        topics: [],
      },
    ]) {
      const res = await app.inject({
        method: "PUT",
        url: `/v1/meetings/${mB}/summary`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: collisionPayload,
      });
      expect(res.statusCode).toBe(409);
      expect(res.json().error.message).toBe("Conflito de identificador no resumo.");
      expect(res.json().error.message).not.toMatch(/outra reuni/i);
    }

    // Colisão concorrente entre reuniões diferentes: exatamente um vence e o outro recebe 409 (nunca 200 silencioso nem 500 P2002).
    const raceSegId = createLocalId();
    const [segRaceA, segRaceB] = await Promise.all([
      app.inject({
        method: "PUT",
        url: `/v1/meetings/${mA}/segments`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: {
          segments: [{ id: raceSegId, startMs: 2000, endMs: 2500, text: "race", source: "system" }],
        },
      }),
      app.inject({
        method: "PUT",
        url: `/v1/meetings/${mB}/segments`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: {
          segments: [{ id: raceSegId, startMs: 2000, endMs: 2500, text: "race", source: "system" }],
        },
      }),
    ]);
    expect([segRaceA.statusCode, segRaceB.statusCode].sort()).toEqual([200, 409]);

    const raceSumId = createLocalId();
    const [sumRaceA, sumRaceB] = await Promise.all([
      app.inject({
        method: "PUT",
        url: `/v1/meetings/${mA}/summary`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: {
          summaryVersionId: raceSumId,
          templateId: "general",
          summary: "Race A",
          decisions: [],
          actionItems: [],
          openQuestions: [],
          topics: [],
        },
      }),
      app.inject({
        method: "PUT",
        url: `/v1/meetings/${mB}/summary`,
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: {
          summaryVersionId: raceSumId,
          templateId: "general",
          summary: "Race B",
          decisions: [],
          actionItems: [],
          openQuestions: [],
          topics: [],
        },
      }),
    ]);
    expect([sumRaceA.statusCode, sumRaceB.statusCode].sort()).toEqual([201, 409]);

    // 3. Paginação determinística em empate de startedAt (limit=1, limit=50, limit=51 -> 400).
    const tiePage1 = await app.inject({
      method: "GET",
      url: `/v1/meetings?workspaceId=${workspaceId}&limit=1`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    expect(tiePage1.statusCode).toBe(200);
    expect(tiePage1.json().items).toHaveLength(1);
    const firstId = tiePage1.json().items[0].id as string;
    const tiePage2 = await app.inject({
      method: "GET",
      url: `/v1/meetings?workspaceId=${workspaceId}&limit=1&cursor=${encodeURIComponent(tiePage1.json().nextCursor as string)}`,
      headers: { authorization: `Bearer ${owner.accessToken}` },
    });
    expect(tiePage2.statusCode).toBe(200);
    expect(tiePage2.json().items).toHaveLength(1);
    const secondId = tiePage2.json().items[0].id as string;
    expect(firstId > secondId).toBe(true);
    expect(new Set([firstId, secondId])).toEqual(new Set([mA, mB]));

    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings?workspaceId=${workspaceId}&limit=50`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(200);
    expect(
      (
        await app.inject({
          method: "GET",
          url: `/v1/meetings?workspaceId=${workspaceId}&limit=51`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        })
      ).statusCode,
    ).toBe(400);
  });

  it("sem deadlock (40P01) na corrida concorrente entre remoção de membro, compartilhamento e exclusão de reunião", async () => {
    const owner = await setupUser("lock-owner@example.com", "Lock Owner");
    const workspaceId = (
      await app.inject({
        method: "POST",
        url: "/v1/workspaces",
        headers: { authorization: `Bearer ${owner.accessToken}` },
        payload: { name: "WS Locks", slug: "ws-locks" },
      })
    ).json().workspace.id as string;

    for (let i = 0; i < 5; i++) {
      const target = await setupUser(`lock-member-${i}@example.com`, `Member ${i}`);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/workspaces/${workspaceId}/members`,
            headers: { authorization: `Bearer ${owner.accessToken}` },
            payload: { email: `lock-member-${i}@example.com`, role: "member" },
          })
        ).statusCode,
      ).toBe(201);

      const meetingId = createLocalId();
      expect(
        (
          await app.inject({
            method: "PUT",
            url: `/v1/meetings/${meetingId}`,
            headers: { authorization: `Bearer ${target.accessToken}` },
            payload: {
              workspaceId,
              title: `Lock Race ${i}`,
              visibility: "private",
              status: "transcribed",
              startedAt: "2026-12-06T20:00:00.000Z",
            },
          })
        ).statusCode,
      ).toBe(201);

      // Dispara remoção de membro + sharing + delete da reunião simultaneamente.
      const [removeRes, shareRes, deleteRes] = await Promise.all([
        app.inject({
          method: "DELETE",
          url: `/v1/workspaces/${workspaceId}/members/${target.user.id}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        }),
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${meetingId}/sharing`,
          headers: { authorization: `Bearer ${target.accessToken}` },
          payload: { visibility: "shared", sharedWithUserIds: [owner.user.id], baseRevision: 1 },
        }),
        app.inject({
          method: "DELETE",
          url: `/v1/meetings/${meetingId}`,
          headers: { authorization: `Bearer ${target.accessToken}` },
        }),
      ]);

      // Nenhuma chamada pode falhar com 500 (ex: deadlock 40P01 ou P2025).
      expect(removeRes.statusCode).toBe(204);
      expect([200, 404, 410]).toContain(shareRes.statusCode);
      expect([204, 404]).toContain(deleteRes.statusCode);

      // Corrida específica contra MeetingShare residual: owner compartilha sua própria reunião
      // com um membro que está sendo removido simultaneamente. Ao fim, zero shares residuais!
      const recipient = await setupUser(`lock-recip-${i}@example.com`, `Recip ${i}`);
      expect(
        (
          await app.inject({
            method: "POST",
            url: `/v1/workspaces/${workspaceId}/members`,
            headers: { authorization: `Bearer ${owner.accessToken}` },
            payload: { email: `lock-recip-${i}@example.com`, role: "member" },
          })
        ).statusCode,
      ).toBe(201);

      const ownerMeetingId = createLocalId();
      expect(
        (
          await app.inject({
            method: "PUT",
            url: `/v1/meetings/${ownerMeetingId}`,
            headers: { authorization: `Bearer ${owner.accessToken}` },
            payload: {
              workspaceId,
              title: `Owner Meeting ${i}`,
              visibility: "private",
              status: "transcribed",
              startedAt: "2026-12-06T20:10:00.000Z",
            },
          })
        ).statusCode,
      ).toBe(201);

      const [removeRecipRes, shareToRecipRes] = await Promise.all([
        app.inject({
          method: "DELETE",
          url: `/v1/workspaces/${workspaceId}/members/${recipient.user.id}`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
        }),
        app.inject({
          method: "PUT",
          url: `/v1/meetings/${ownerMeetingId}/sharing`,
          headers: { authorization: `Bearer ${owner.accessToken}` },
          payload: {
            visibility: "shared",
            sharedWithUserIds: [recipient.user.id],
            baseRevision: 1,
          },
        }),
      ]);

      expect(removeRecipRes.statusCode).toBe(204);
      // Ou /sharing rodou antes (200) e DELETE member revogou o share em seguida,
      // ou DELETE member rodou antes e /sharing viu que o destinatário já não é membro (400).
      expect([200, 400]).toContain(shareToRecipRes.statusCode);
      expect(
        await db.prisma.meetingShare.count({
          where: { userId: recipient.user.id, meeting: { workspaceId } },
        }),
      ).toBe(0);
    }
  });
});
