import { createHmac } from "node:crypto";
import { assertDisposableDatabaseUrl, createDatabaseClient } from "@pauta/database";
import { createLocalId, createSafeLogger } from "@pauta/shared";
import fc from "fast-check";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import { buildServer } from "../server.ts";

const databaseUrl = process.env.DATABASE_URL;
assertDisposableDatabaseUrl(databaseUrl);
const redisUrl = process.env.PAUTA_TEST_REDIS_URL;
const webhookKey = Buffer.alloc(32, 7);
const clickupKey = Buffer.alloc(32, 9);
const signingSecret = "CANARIO_HMAC_WEBHOOK_SINTETICO_007";
const webhookUrl = "https://receiver.example/private-path-canary";

describe("automações (PostgreSQL)", () => {
  let app: FastifyInstance;
  let db: ReturnType<typeof createDatabaseClient>;
  let logs: string[];

  beforeAll(async () => {
    db = createDatabaseClient(databaseUrl ?? "");
    logs = [];
    app = buildServer({
      prisma: db.prisma,
      config: {
        databaseUrl: databaseUrl ?? "",
        authSecret: "pauta-automation-test-secret-minimum-32-bytes",
        host: "127.0.0.1",
        port: 0,
        accessTokenTtlSec: 900,
        refreshTokenTtlSec: 3600,
        refreshGraceWindowSec: 15,
        webhookKey,
        clickupKey,
      },
      logSink: (line) => logs.push(line),
    });
    await app.ready();
  });

  async function resetDatabase() {
    await db.prisma
      .$executeRaw`TRUNCATE TABLE "workspaces", "users", "deleted_meeting_tombstones" CASCADE`;
  }

  beforeEach(async () => {
    await resetDatabase();
    logs.length = 0;
  });

  afterAll(async () => {
    await app.close();
    await db.disconnect();
  });

  async function register(email: string) {
    const response = await app.inject({
      method: "POST",
      url: "/v1/auth/register",
      payload: { email, name: "Pessoa sintética", password: "SenhaSinteticaForte!2026" },
    });
    expect(response.statusCode).toBe(201);
    return { authorization: `Bearer ${response.json().accessToken}` };
  }

  async function fixture() {
    const headers = await register("owner@example.com");
    const response = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers,
      payload: { name: "Workspace de teste", slug: "automation-workspace" },
    });
    expect(response.statusCode).toBe(201);
    const workspaceId: string = response.json().workspace.id;
    const meetingId = createLocalId();
    const meetingUrl = `/v1/meetings/${meetingId}`;
    const meeting = await app.inject({
      method: "PUT",
      url: meetingUrl,
      headers,
      payload: {
        workspaceId,
        type: "technical",
        status: "transcribed",
        title: "Reunião sintética",
        startedAt: "2026-12-07T10:00:00.000Z",
      },
    });
    expect(meeting.statusCode).toBe(201);
    const rulesUrl = `/v1/automations?workspaceId=${workspaceId}`;
    const runsUrl = `/v1/automation-runs?workspaceId=${workspaceId}`;
    const summaryVersionId = createLocalId();
    const evidenceId = createLocalId();
    const segments = await app.inject({
      method: "PUT",
      url: `${meetingUrl}/segments`,
      headers,
      payload: {
        segments: [
          {
            id: evidenceId,
            startMs: 0,
            endMs: 1000,
            text: "CANARIO_DA_TRANSCRICAO_SINTETICA",
            source: "microphone",
          },
        ],
      },
    });
    expect(segments.statusCode).toBe(200);
    const item = {
      id: createLocalId(),
      title: "CANARIO_DA_TAREFA_SINTETICA",
      assignee: null,
      dueDate: null,
      segmentIds: [evidenceId],
      status: "confirmed",
    };
    async function createRule(rule: Record<string, unknown> = {}) {
      const created = await app.inject({
        method: "POST",
        url: "/v1/automations",
        headers,
        payload: { workspaceId, name: "Regra sintética", action: "webhook", ...rule },
      });
      expect(created.statusCode).toBe(201);
      return created.json().rule as { id: string; revision: number };
    }
    async function saveSummary(baseRevision?: number) {
      const saved = await app.inject({
        method: "PUT",
        url: `${meetingUrl}/summary`,
        headers,
        payload: {
          summaryVersionId,
          templateId: "technical",
          summary: `CANARIO_DO_RESUMO_SINTETICO ${baseRevision ?? 0}`,
          actionItems: [item, { ...item, id: createLocalId(), status: "pending_review" }],
          decisions: [],
          openQuestions: [],
          topics: [],
          baseRevision,
        },
      });
      expect(saved.statusCode).toBe(baseRevision === undefined ? 201 : 200);
      const revision = saved.json().summary.revision as number;
      const event = await db.prisma.automationOutboxEvent.findFirstOrThrow({
        where: { summaryVersionId, summaryRevision: revision },
        select: { id: true },
      });
      return event.id;
    }
    async function listRuns() {
      const response = await app.inject({ method: "GET", url: runsUrl, headers });
      expect(response.statusCode).toBe(200);
      return response.json().items as Array<{
        id: string;
        ruleId: string;
        actionItemId: string | null;
        status: string;
        approvedAt: string | null;
        webhookOrigin: string | null;
        delivery: {
          status: string;
          httpStatus: number | null;
          externalTaskId: string | null;
        } | null;
      }>;
    }
    return {
      headers,
      workspaceId,
      meetingId,
      meetingUrl,
      rulesUrl,
      runsUrl,
      item,
      createRule,
      saveSummary,
      listRuns,
    };
  }

  it("expõe o título confirmado na prévia restrita à revisão e ao workspace", async () => {
    const f = await fixture();
    await f.createRule({
      action: "clickup",
      clickup: { workspaceId: "101", listId: "202", accessToken: "CANARIO_TOKEN_CLICKUP_PREVIA" },
    });
    const { processAutomationEvent } = await import("@pauta/worker");
    await processAutomationEvent(db.prisma, await f.saveSummary());
    const [run] = await f.listRuns();
    expect(run).toMatchObject({ meetingTitle: "Reunião sintética", canApprove: true });
    const runUrl = `/v1/automation-runs/${run?.id}`;
    const preview = await app.inject({
      url: `${runUrl}/review?workspaceId=${f.workspaceId}`,
      headers: f.headers,
    });
    expect(preview.statusCode).toBe(200);
    expect(preview.json()).toEqual({ run, actionItemTitle: f.item.title });
    expect(preview.body).not.toContain("CANARIO_TOKEN_CLICKUP_PREVIA");
    expect(preview.body).not.toContain("CANARIO_DO_RESUMO_SINTETICO");

    const wrongWorkspace = createLocalId();
    const mismatched = await app.inject({
      method: "POST",
      url: `${runUrl}/approve?workspaceId=${wrongWorkspace}`,
      headers: f.headers,
      payload: { clickupAssigneeId: "404" },
    });
    expect(mismatched.statusCode).toBe(404);
    await f.saveSummary(1);
    const stale = await app.inject({
      url: `${runUrl}/review?workspaceId=${f.workspaceId}`,
      headers: f.headers,
    });
    expect(stale.statusCode).toBe(409);
  });

  it.skipIf(!redisUrl)(
    "cria no ClickUp uma única tarefa com responsável confirmado",
    async () => {
      const endpoint = new URL(redisUrl ?? "");
      expect(endpoint.hostname).toBe("127.0.0.1");
      const f = await fixture();
      const accessToken = "CANARIO_TOKEN_CLICKUP_SINTETICO";
      await f.createRule({
        action: "clickup",
        clickup: {
          workspaceId: "101",
          listId: "202",
          accessToken,
        },
      });

      const rules = await app.inject({ method: "GET", url: f.rulesUrl, headers: f.headers });
      expect(rules.json().items).toContainEqual(
        expect.objectContaining({
          clickup: { workspaceId: "101", listId: "202" },
        }),
      );
      expect(rules.body).not.toContain(accessToken);

      const { startAutomationWorker } = await import("@pauta/worker");
      const posts: unknown[] = [];
      let malformedResponse = false;
      const clickupFetch: typeof fetch = async (input, init) => {
        const url = new URL(String(input));
        expect(url.origin).toBe("https://api.clickup.com");
        expect(new Headers(init?.headers).get("authorization")).toBe(`Bearer ${accessToken}`);
        expect(init?.redirect).toBe("error");
        switch (url.pathname) {
          case "/api/v2/list/202":
            return Response.json({ id: "202", space: { id: "303" } });
          case "/api/v2/team/101/space":
            return Response.json({ spaces: [{ id: "303" }] });
          case "/api/v2/list/202/member":
            return Response.json({ members: [{ id: 404 }] });
          case "/api/v2/list/202/task":
            expect(init?.method).toBe("POST");
            posts.push(JSON.parse(String(init?.body)));
            return Response.json(malformedResponse ? {} : { id: "task_007" });
          default:
            throw new Error("Rota ClickUp inesperada no teste.");
        }
      };
      const settings = {
        prisma: db.prisma,
        redisUrl: endpoint.href,
        queuePrefix: `pauta-test-${createLocalId()}`,
        pollIntervalMs: 50,
        clickupKey,
        clickupFetch,
        logger: createSafeLogger((line) => logs.push(line)),
      };

      const worker = startAutomationWorker(settings);
      let firstRunId: string;
      try {
        await f.saveSummary();
        await expect.poll(async () => (await f.listRuns()).length).toBe(1);
        const [run] = await f.listRuns();
        if (!run) throw new Error("Execução ClickUp de teste ausente.");
        firstRunId = run.id;
        const approveUrl = `/v1/automation-runs/${run.id}/approve`;
        const noAssignee = await app.inject({
          method: "POST",
          url: approveUrl,
          headers: f.headers,
        });
        expect(noAssignee.statusCode).toBe(400);
        expect((await f.listRuns())[0]?.status).toBe("pending_approval");
        expect(posts).toEqual([]);

        const approve = () =>
          app.inject({
            method: "POST",
            url: approveUrl,
            headers: f.headers,
            payload: { clickupAssigneeId: "404" },
          });
        for (const response of await Promise.all([approve(), approve(), approve()])) {
          expect(response.statusCode).toBe(200);
        }
        await expect
          .poll(async () => (await f.listRuns())[0]?.delivery?.externalTaskId)
          .toBe("task_007");
        expect(posts).toEqual([
          {
            name: f.item.title,
            assignees: [404],
            description: `Pauta run ${run.id}`,
          },
        ]);
        const changed = await app.inject({
          method: "POST",
          url: approveUrl,
          headers: f.headers,
          payload: { clickupAssigneeId: "405" },
        });
        expect(changed.statusCode).toBe(409);
      } finally {
        await worker.close();
      }

      const restarted = startAutomationWorker(settings);
      try {
        malformedResponse = true;
        await f.saveSummary(1);
        await expect.poll(async () => (await f.listRuns()).length).toBe(2);
        const next = (await f.listRuns()).find((run) => run.id !== firstRunId);
        if (!next) throw new Error("Segunda execução ClickUp ausente.");
        expect(
          (
            await app.inject({
              method: "POST",
              url: `/v1/automation-runs/${next.id}/approve`,
              headers: f.headers,
              payload: { clickupAssigneeId: "404" },
            })
          ).statusCode,
        ).toBe(200);
        await expect
          .poll(
            async () => (await f.listRuns()).find((run) => run.id === next.id)?.delivery?.status,
          )
          .toBe("uncertain");
        expect(posts).toHaveLength(2);
        expect(logs.join("\n")).not.toContain(accessToken);
        expect(logs.join("\n")).not.toContain(f.item.title);
      } finally {
        await restarted.close();
      }
    },
    25_000,
  );

  it.skipIf(!redisUrl)(
    "entrega somente após a aprovação, assina o payload e preserva o histórico no restart",
    async () => {
      const endpoint = new URL(redisUrl ?? "");
      expect(endpoint.hostname).toBe("127.0.0.1");
      const f = await fixture();
      const rule = await f.createRule({ webhook: { url: webhookUrl, signingSecret } });
      const listed = await app.inject({ method: "GET", url: f.rulesUrl, headers: f.headers });
      expect(listed.json().items).toContainEqual(
        expect.objectContaining({
          id: rule.id,
          webhookOrigin: "https://receiver.example",
        }),
      );
      expect(listed.body).not.toContain("private-path-canary");
      expect(listed.body).not.toContain(signingSecret);

      const sent: Array<{ url: string; body: string; headers: Record<string, string> }> = [];
      const { startAutomationWorker } = await import("@pauta/worker");
      const options = {
        prisma: db.prisma,
        redisUrl: endpoint.href,
        queuePrefix: `pauta-test-${createLocalId()}`,
        pollIntervalMs: 50,
        webhookKey,
        prepareWebhook: async (url: string) => ({
          kind: "ready" as const,
          async send(body: string, headers: Record<string, string>) {
            sent.push({ url, body, headers });
            return 204;
          },
        }),
        logger: createSafeLogger((line) => logs.push(line)),
      };
      const worker = startAutomationWorker(options);
      let deliveredRunId: string;
      try {
        await f.saveSummary();
        await expect.poll(async () => (await f.listRuns()).length).toBe(1);
        const [run] = await f.listRuns();
        if (!run) throw new Error("Execução de teste ausente.");
        deliveredRunId = run.id;
        expect(run).toMatchObject({
          status: "pending_approval",
          webhookOrigin: "https://receiver.example",
        });
        expect(sent).toEqual([]);
        const approve = () =>
          app.inject({
            method: "POST",
            url: `/v1/automation-runs/${run.id}/approve`,
            headers: f.headers,
          });
        for (const response of await Promise.all([approve(), approve(), approve()])) {
          expect(response.statusCode).toBe(200);
        }
        await expect.poll(async () => (await f.listRuns())[0]?.delivery?.status).toBe("delivered");
      } finally {
        await worker.close();
      }

      const restarted = startAutomationWorker(options);
      try {
        await f.saveSummary(1);
        await expect.poll(async () => (await f.listRuns()).length).toBe(2);
        expect(await f.listRuns()).toContainEqual(
          expect.objectContaining({
            id: deliveredRunId,
            delivery: expect.objectContaining({ status: "delivered", httpStatus: 204 }),
          }),
        );
        expect(sent).toHaveLength(1);
        const [delivery] = sent;
        if (!delivery) throw new Error("Entrega de teste ausente.");
        expect(delivery.url).toBe(webhookUrl);
        expect(JSON.parse(delivery.body)).toEqual({
          id: deliveredRunId,
          type: "meeting.processed",
          meetingId: f.meetingId,
          summaryVersionId: expect.any(String),
          summaryRevision: 1,
        });
        const timestamp = delivery.headers["x-pauta-timestamp"];
        expect(timestamp).toMatch(/^\d+$/);
        const expected = createHmac("sha256", signingSecret)
          .update(`${timestamp}.${deliveredRunId}.${delivery.body}`)
          .digest("hex");
        expect(delivery.headers["x-pauta-signature"]).toBe(`sha256=${expected}`);
        expect(delivery.headers["x-pauta-delivery-id"]).toBe(deliveredRunId);
        expect(logs.join("\n")).not.toMatch(/CANARIO|private-path-canary/);
      } finally {
        await restarted.close();
      }
    },
    25_000,
  );

  it("cancela uma aprovação obsoleta antes de consultar o ClickUp", async () => {
    const f = await fixture();
    await f.createRule({
      action: "clickup",
      clickup: {
        workspaceId: "101",
        listId: "202",
        accessToken: "CANARIO_TOKEN_CLICKUP_SINTETICO",
      },
    });
    const { deliverClickup, processAutomationEvent } = await import("@pauta/worker");
    await processAutomationEvent(db.prisma, await f.saveSummary());
    const [run] = await f.listRuns();
    if (!run) throw new Error("Execução de teste ausente.");
    const authorized = await app.inject({
      method: "POST",
      url: `/v1/automation-runs/${run.id}/approve`,
      headers: f.headers,
      payload: { clickupAssigneeId: "404" },
    });
    expect(authorized.statusCode).toBe(200);
    await f.saveSummary(1);

    const requests: string[] = [];
    await deliverClickup(db.prisma, run.id, clickupKey, async (input, init) => {
      requests.push(init?.method ?? "GET");
      switch (new URL(String(input)).pathname) {
        case "/api/v2/list/202":
          return Response.json({ id: "202", space: { id: "303" } });
        case "/api/v2/team/101/space":
          return Response.json({ spaces: [{ id: "303" }] });
        case "/api/v2/list/202/member":
          return Response.json({ members: [{ id: 404 }] });
        default:
          return Response.json({ id: "unexpected-task" });
      }
    });
    expect(requests).toEqual([]);
    expect((await f.listRuns())[0]?.delivery?.status).toBe("cancelled");
  });

  it("cancela a entrega de uma revisão alterada e não reenvia uma tentativa incerta", async () => {
    const f = await fixture();
    await f.createRule({ webhook: { url: webhookUrl, signingSecret } });
    const { deliverWebhook, processAutomationEvent } = await import("@pauta/worker");
    const original = await f.saveSummary();
    await processAutomationEvent(db.prisma, original);
    const [stale] = await f.listRuns();
    if (!stale) throw new Error("Execução de teste ausente.");
    const approve = (id: string) =>
      app.inject({
        method: "POST",
        url: `/v1/automation-runs/${id}/approve`,
        headers: f.headers,
      });
    expect((await approve(stale.id)).statusCode).toBe(200);

    let nextEvent = "";
    let sends = 0;
    await deliverWebhook(db.prisma, stale.id, webhookKey, async () => {
      nextEvent = await f.saveSummary(1);
      return {
        kind: "ready",
        async send() {
          sends += 1;
          return 204;
        },
      };
    });
    expect(sends).toBe(0);
    expect(await f.listRuns()).toContainEqual(
      expect.objectContaining({
        id: stale.id,
        delivery: expect.objectContaining({ status: "cancelled", httpStatus: null }),
      }),
    );

    await processAutomationEvent(db.prisma, nextEvent);
    const next = (await f.listRuns()).find((run) => run.id !== stale.id);
    if (!next) throw new Error("Segunda execução de teste ausente.");
    expect((await approve(next.id)).statusCode).toBe(200);
    await fc.assert(
      fc.asyncProperty(fc.integer({ min: 2, max: 5 }), async (copies) => {
        await Promise.all(
          Array.from({ length: copies }, () =>
            deliverWebhook(db.prisma, next.id, webhookKey, async () => ({
              kind: "ready",
              async send() {
                sends += 1;
                throw new Error("CANARIO_FALHA_SINTETICA_WEBHOOK");
              },
            })),
          ),
        );
        expect(sends).toBe(1);
        expect(await f.listRuns()).toContainEqual(
          expect.objectContaining({
            id: next.id,
            delivery: expect.objectContaining({ status: "uncertain", httpStatus: null }),
          }),
        );
      }),
      { numRuns: 6 },
    );
    expect(logs.join("\n")).not.toContain("CANARIO_FALHA_SINTETICA_WEBHOOK");
  }, 20_000);

  it("só gestores configuram regras e a leitura e aprovação respeitam a reunião", async () => {
    const f = await fixture();
    const admin = await register("admin@example.com");
    const member = await register("member@example.com");
    const foreign = await register("foreign@example.com");
    for (const [email, role] of [
      ["admin@example.com", "admin"],
      ["member@example.com", "member"],
    ]) {
      const added = await app.inject({
        method: "POST",
        url: `/v1/workspaces/${f.workspaceId}/members`,
        headers: f.headers,
        payload: { email, role },
      });
      expect(added.statusCode).toBe(201);
    }
    expect((await app.inject({ method: "GET", url: f.rulesUrl, headers: member })).statusCode).toBe(
      403,
    );
    expect(
      (await app.inject({ method: "GET", url: f.rulesUrl, headers: foreign })).statusCode,
    ).toBe(404);

    const rule = await f.createRule();
    const eventId = await f.saveSummary();
    const { processAutomationEvent } = await import("@pauta/worker");
    await processAutomationEvent(db.prisma, eventId);
    const [run] = await f.listRuns();
    expect(run).toMatchObject({ ruleId: rule.id, status: "pending_approval", approvedAt: null });
    const approveUrl = `/v1/automation-runs/${run?.id}/approve`;
    const hidden = await app.inject({ method: "GET", url: f.runsUrl, headers: admin });
    expect(hidden.json().items).toEqual([]);
    expect(
      (await app.inject({ method: "POST", url: approveUrl, headers: foreign })).statusCode,
    ).toBe(404);
    expect((await app.inject({ method: "POST", url: approveUrl, headers: admin })).statusCode).toBe(
      404,
    );

    const shared = await app.inject({
      method: "PUT",
      url: `${f.meetingUrl}/sharing`,
      headers: f.headers,
      payload: { visibility: "workspace", baseRevision: 1 },
    });
    expect(shared.statusCode).toBe(200);
    expect((await app.inject({ method: "POST", url: approveUrl, headers: admin })).statusCode).toBe(
      403,
    );
    const approvals = await Promise.all(
      Array.from({ length: 3 }, () =>
        app.inject({ method: "POST", url: approveUrl, headers: f.headers }),
      ),
    );
    for (const approval of approvals) expect(approval.statusCode).toBe(200);
    expect(approvals[0]?.json().run).toEqual(approvals[2]?.json().run);
    expect((await f.listRuns())[0]).toMatchObject({
      status: "approved",
      approvedAt: expect.any(String),
    });

    const changed = await app.inject({
      method: "PUT",
      url: `/v1/automations/${rule.id}?workspaceId=${f.workspaceId}`,
      headers: admin,
      payload: { name: "Regra desativada", action: "webhook", enabled: false, baseRevision: 1 },
    });
    expect(changed.statusCode).toBe(200);
    expect((await f.listRuns())[0]).toMatchObject({
      status: "superseded",
      approvedAt: expect.any(String),
    });
    expect(
      (await app.inject({ method: "POST", url: approveUrl, headers: f.headers })).statusCode,
    ).toBe(409);
  });

  it("materializa somente regras e tarefas elegíveis sob entregas concorrentes e revisões obsoletas", async () => {
    const { processAutomationEvent } = await import("@pauta/worker");
    await fc.assert(
      fc.asyncProperty(fc.array(fc.boolean(), { maxLength: 8 }), async (retries) => {
        await resetDatabase();
        const f = await fixture();
        const eligible = await f.createRule({ action: "clickup", meetingType: "technical" });
        const webhook = await f.createRule({ requiresActionItem: true });
        await f.createRule({ meetingType: "commercial" });
        await f.createRule({ requiresDecision: true });
        await f.createRule({ enabled: false });
        const stale = await f.saveSummary();
        const current = await f.saveSummary(1);
        await f.createRule({ name: "Criada após o evento" });

        await Promise.all(
          [
            stale,
            current,
            ...retries.map((replayCurrent) => (replayCurrent ? current : stale)),
          ].map((eventId) => processAutomationEvent(db.prisma, eventId)),
        );
        const runs = await f.listRuns();
        expect(runs).toHaveLength(2);
        expect(runs).toEqual(
          expect.arrayContaining([
            expect.objectContaining({
              ruleId: eligible.id,
              actionItemId: f.item.id,
              status: "pending_approval",
            }),
            expect.objectContaining({
              ruleId: webhook.id,
              actionItemId: null,
              status: "pending_approval",
            }),
          ]),
        );
      }),
      { numRuns: 12, examples: [[[false, true, true]]] },
    );
    expect(logs.join("\n")).not.toContain("CANARIO_");
  }, 25_000);

  it.skipIf(!redisUrl)(
    "retoma a fila real após reiniciar e publica o que ficou pendente no outbox",
    async () => {
      const configuredRedis = new URL(redisUrl ?? "");
      expect(configuredRedis.hostname).toBe("127.0.0.1");
      const f = await fixture();
      const rule = await f.createRule();
      const eventId = await f.saveSummary();
      const { startAutomationWorker } = await import("@pauta/worker");
      const options = {
        prisma: db.prisma,
        redisUrl: configuredRedis.href,
        logger: createSafeLogger((line) => logs.push(line)),
        pollIntervalMs: 100,
        queuePrefix: `pauta-test-${createLocalId()}`,
      };
      const first = startAutomationWorker(options);
      try {
        await expect.poll(async () => (await f.listRuns()).length, { timeout: 8_000 }).toBe(1);
      } finally {
        await first.close();
      }
      const original = await f.listRuns();
      await f.saveSummary(1);
      const restarted = startAutomationWorker(options);
      try {
        await expect.poll(async () => (await f.listRuns()).length, { timeout: 8_000 }).toBe(2);
        expect(await f.listRuns()).toEqual(
          expect.arrayContaining([
            expect.objectContaining({ id: original[0]?.id, ruleId: rule.id, status: "superseded" }),
            expect.objectContaining({ ruleId: rule.id, status: "pending_approval" }),
          ]),
        );
        expect(
          (await db.prisma.automationOutboxEvent.findUniqueOrThrow({ where: { id: eventId } }))
            .processedAt,
        ).toBeInstanceOf(Date);
        expect(logs.join("\n")).not.toContain("CANARIO_");
      } finally {
        await restarted.close();
      }
    },
    25_000,
  );
});
