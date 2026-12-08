import { fileURLToPath } from "node:url";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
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
  authSecret: "pauta-test-auth-secret-minimum-32-bytes-long-0006",
  host: "127.0.0.1",
  port: 0,
  accessTokenTtlSec: 900,
  refreshTokenTtlSec: 3600,
  refreshGraceWindowSec: 15,
};

// Canários sintéticos: nunca podem aparecer nos logs da API (INV-12).
const QUERY_CANARY = "zibelinacanario";
const SEGMENT_CANARY = "quixabeiracanario";

interface Hit {
  meetingId: string;
  meetingTitle: string;
  meetingStartedAt: string;
  segmentId: string;
  startMs: number;
  endMs: number;
  text: string;
  truncated: boolean;
}

describe("@pauta/api (PostgreSQL integration — busca textual e revalidação, Spec 006)", () => {
  let db: DatabaseHandle;
  let app: FastifyInstance;
  let logLines: string[];
  let apiUrl: string;

  beforeAll(async () => {
    db = createDatabaseClient(TEST_CONFIG.databaseUrl);
    logLines = [];
    app = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      logSink: (line) => logLines.push(line),
    });
    apiUrl = await app.listen({ host: "127.0.0.1", port: 0 });
  });

  beforeEach(async () => {
    logLines.length = 0;
    await db.prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "audit_logs", "action_items", "decisions", "summary_versions", "notes",
        "capture_gaps", "transcript_segments", "meeting_shares",
        "deleted_meeting_tombstones", "meetings", "memberships", "workspaces",
        "auth_sessions", "users"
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
      payload: { email, name, password: "SenhaForteBusca!2026" },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as { user: { id: string }; accessToken: string };
  }

  async function createWorkspace(token: string, slug: string): Promise<string> {
    const res = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { authorization: `Bearer ${token}` },
      payload: { name: `WS ${slug}`, slug },
    });
    expect(res.statusCode).toBe(201);
    return res.json().workspace.id as string;
  }

  async function addMember(token: string, workspaceId: string, email: string, role: string) {
    const res = await app.inject({
      method: "POST",
      url: `/v1/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${token}` },
      payload: { email, role },
    });
    expect(res.statusCode).toBe(201);
  }

  async function putMeeting(
    token: string,
    workspaceId: string,
    title: string,
    visibility: "private" | "workspace",
    segments: Array<{ id: string; startMs: number; text: string; final?: boolean }>,
  ): Promise<string> {
    const id = createLocalId();
    const put = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${id}`,
      headers: { authorization: `Bearer ${token}` },
      payload: {
        workspaceId,
        title,
        visibility,
        status: "transcribed",
        startedAt: "2026-12-07T10:00:00.000Z",
      },
    });
    expect(put.statusCode).toBe(201);
    if (segments.length > 0) {
      const seg = await app.inject({
        method: "PUT",
        url: `/v1/meetings/${id}/segments`,
        headers: { authorization: `Bearer ${token}` },
        payload: {
          segments: segments.map((s) => ({
            id: s.id,
            startMs: s.startMs,
            endMs: s.startMs + 4_000,
            text: s.text,
            source: "microphone",
            final: s.final ?? true,
          })),
        },
      });
      expect(seg.statusCode).toBeLessThan(300);
    }
    return id;
  }

  function search(token: string, payload: unknown) {
    return app.inject({
      method: "POST",
      url: "/v1/search",
      headers: { authorization: `Bearer ${token}` },
      payload: payload as Record<string, unknown>,
    });
  }

  function revalidate(token: string, payload: unknown) {
    return app.inject({
      method: "POST",
      url: "/v1/search/revalidate",
      headers: { authorization: `Bearer ${token}` },
      payload: payload as Record<string, unknown>,
    });
  }

  /** Workspace com dono, membro e viewer; reunião aberta ao workspace com fatos conhecidos. */
  async function seedScenario() {
    const owner = await setupUser("dona@example.com", "Dona");
    const member = await setupUser("membro@example.com", "Membro");
    const viewer = await setupUser("leitora@example.com", "Leitora");
    const outsider = await setupUser("externo@example.com", "Externo");
    const workspaceId = await createWorkspace(owner.accessToken, "ws-busca");
    const otherWorkspaceId = await createWorkspace(outsider.accessToken, "ws-outro");
    await addMember(owner.accessToken, workspaceId, "membro@example.com", "member");
    await addMember(owner.accessToken, workspaceId, "leitora@example.com", "viewer");

    const openMeetingId = await putMeeting(
      member.accessToken,
      workspaceId,
      "Renovação do contrato",
      "workspace",
      [
        { id: "seg-abertura", startMs: 0, text: "Bom dia a todos, vamos começar." },
        {
          id: "seg-prazo",
          startMs: 65_000,
          text: "O prazo do contrato ficou para quinze de março.",
        },
        {
          id: "seg-parcial",
          startMs: 70_000,
          text: "O prazo do contrato parcial ainda não foi fechado.",
          final: false,
        },
        { id: "seg-orcamento", startMs: 120_000, text: "O orçamento aprovado foi de cem mil." },
      ],
    );
    const privateMeetingId = await putMeeting(
      member.accessToken,
      workspaceId,
      "Privada do membro",
      "private",
      [{ id: "seg-privado", startMs: 1_000, text: "O prazo do contrato privado é sigiloso." }],
    );
    const foreignMeetingId = await putMeeting(
      outsider.accessToken,
      otherWorkspaceId,
      "Outro tenant",
      "workspace",
      [{ id: "seg-estrangeiro", startMs: 2_000, text: "O prazo do contrato de outro tenant." }],
    );
    return {
      owner,
      member,
      viewer,
      outsider,
      workspaceId,
      otherWorkspaceId,
      openMeetingId,
      privateMeetingId,
      foreignMeetingId,
    };
  }

  function mcpTransport(workspaceId: string, token: string) {
    return new StdioClientTransport({
      command: process.execPath,
      args: [fileURLToPath(new URL("../mcp/main.ts", import.meta.url))],
      env: {
        PAUTA_MCP_API_URL: apiUrl,
        PAUTA_MCP_WORKSPACE_ID: workspaceId,
        PAUTA_MCP_ACCESS_TOKEN: token,
      },
      stderr: "pipe",
    });
  }

  it("MCP stdio anuncia as ferramentas somente leitura e respeita logout no mesmo processo", async () => {
    const s = await seedScenario();
    const client = new Client({ name: "pauta-integration", version: "1.0.0" });
    const transport = mcpTransport(s.workspaceId, s.owner.accessToken);
    const stderr: string[] = [];
    transport.stderr?.on("data", (chunk: Buffer) => stderr.push(chunk.toString("utf8")));
    try {
      await client.connect(transport);
      const { tools } = await client.listTools();
      expect(tools.map((tool) => tool.name).sort()).toEqual([
        "get_meeting",
        "list_action_items",
        "list_decisions",
        "search_meetings",
      ]);
      expect(tools.every((tool) => tool.annotations?.readOnlyHint === true)).toBe(true);
      const request = {
        name: "search_meetings",
        arguments: { query: `prazo do contrato ${QUERY_CANARY}` },
      };
      const result = await client.callTool(request);
      expect(result.isError).toBeFalsy();
      expect(result.structuredContent).toEqual({
        items: [
          {
            meetingId: s.openMeetingId,
            meetingTitle: "Renovação do contrato",
            meetingStartedAt: "2026-12-07T10:00:00.000Z",
            segmentId: "seg-prazo",
            startMs: 65_000,
            endMs: 69_000,
            text: "O prazo do contrato ficou para quinze de março.",
            truncated: false,
          },
        ],
      });

      const logout = await app.inject({
        method: "POST",
        url: "/v1/auth/logout",
        headers: { authorization: `Bearer ${s.owner.accessToken}` },
      });
      expect(logout.statusCode).toBe(204);
      const denied = await client.callTool(request);
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toBeUndefined();
      const logs = [...logLines, ...stderr].join("\n");
      for (const value of [QUERY_CANARY, "quinze de março", s.owner.accessToken]) {
        expect(logs).not.toContain(value);
      }
    } finally {
      await client.close();
    }
  }, 30_000);

  it("MCP stdio lê detalhes e lista itens confirmados da versão atual com paginação", async () => {
    const s = await seedScenario();
    const note = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${s.openMeetingId}/notes`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
      payload: { content: "Nota sintética fora da projeção" },
    });
    expect(note.statusCode).toBeLessThan(300);

    for (const version of ["old", "current"]) {
      const summary = await app.inject({
        method: "PUT",
        url: `/v1/meetings/${s.openMeetingId}/summary`,
        headers: { authorization: `Bearer ${s.member.accessToken}` },
        payload: {
          summaryVersionId: `version-${version}`,
          templateId: "technical",
          summary: version === "current" ? "Renovação em março." : "Resumo anterior.",
          decisions: [
            { id: `${version}-a`, text: "Aprovar", segmentIds: ["seg-prazo"], status: "confirmed" },
            {
              id: `${version}-b`,
              text: "Pendente",
              segmentIds: ["seg-prazo"],
              status: "pending_review",
            },
            { id: `${version}-c`, text: "Agendar", segmentIds: ["seg-prazo"], status: "confirmed" },
            {
              id: `${version}-d`,
              text: "Descartada",
              segmentIds: ["seg-prazo"],
              status: "dismissed",
            },
          ],
          actionItems: [
            {
              id: `${version}-task`,
              title: "Enviar minuta",
              assignee: null,
              dueDate: null,
              segmentIds: ["seg-prazo"],
              status: "confirmed",
            },
            {
              id: `${version}-draft`,
              title: "Tarefa pendente",
              assignee: "Rui",
              dueDate: null,
              segmentIds: ["seg-prazo"],
              status: "pending_review",
            },
          ],
          topics: [],
          openQuestions: [],
        },
      });
      expect(summary.statusCode).toBe(201);
    }
    const client = new Client({ name: "pauta-integration", version: "1.0.0" });
    const args = { meetingId: s.openMeetingId };
    try {
      await client.connect(mcpTransport(s.workspaceId, s.viewer.accessToken));
      const detail = await client.callTool({ name: "get_meeting", arguments: args });
      expect(detail.structuredContent).toEqual({
        meeting: {
          id: s.openMeetingId,
          title: "Renovação do contrato",
          type: "general",
          status: "transcribed",
          visibility: "workspace",
          startedAt: "2026-12-07T10:00:00.000Z",
          endedAt: null,
          durationMs: 0,
        },
        summary: { id: "version-current", revision: 1, text: "Renovação em março." },
      });
      const first = await client.callTool({
        name: "list_decisions",
        arguments: { ...args, limit: 1 },
      });
      const summary = { id: "version-current", revision: 1 };
      expect(first.structuredContent).toEqual({
        meetingId: s.openMeetingId,
        summary,
        items: [{ id: "current-a", text: "Aprovar", segmentIds: ["seg-prazo"] }],
        nextCursor: "current-a",
      });
      const second = await client.callTool({
        name: "list_decisions",
        arguments: { ...args, limit: 1, cursor: "current-a" },
      });
      expect(second.structuredContent).toEqual({
        meetingId: s.openMeetingId,
        summary,
        items: [{ id: "current-c", text: "Agendar", segmentIds: ["seg-prazo"] }],
        nextCursor: null,
      });
      const tasks = await client.callTool({ name: "list_action_items", arguments: args });
      expect(tasks.structuredContent).toEqual({
        meetingId: s.openMeetingId,
        summary,
        items: [
          {
            id: "current-task",
            title: "Enviar minuta",
            assignee: null,
            dueDate: null,
            segmentIds: ["seg-prazo"],
          },
        ],
        nextCursor: null,
      });
      const meetingId = await putMeeting(
        s.member.accessToken,
        s.workspaceId,
        "Sem resumo",
        "workspace",
        [],
      );
      const empty = await client.callTool({ name: "list_action_items", arguments: { meetingId } });
      expect(empty.structuredContent).toEqual({
        meetingId,
        summary: null,
        items: [],
        nextCursor: null,
      });
    } finally {
      await client.close();
    }
  }, 30_000);

  it("MCP stdio mantém as leituras no workspace configurado e revalida acesso a cada chamada", async () => {
    const s = await seedScenario();
    await addMember(s.outsider.accessToken, s.otherWorkspaceId, "leitora@example.com", "viewer");
    const sharing = (visibility: string, sharedWithUserIds: string[], baseRevision: number) =>
      app.inject({
        method: "PUT",
        url: `/v1/meetings/${s.privateMeetingId}/sharing`,
        headers: { authorization: `Bearer ${s.member.accessToken}` },
        payload: { visibility, sharedWithUserIds, baseRevision },
      });
    const client = new Client({ name: "pauta-integration", version: "1.0.0" });
    const names = ["get_meeting", "list_decisions", "list_action_items"] as const;
    const read = (name: (typeof names)[number], meetingId: string) =>
      client.callTool({ name, arguments: { meetingId } });
    try {
      await client.connect(mcpTransport(s.workspaceId, s.viewer.accessToken));
      expect((await sharing("shared", [s.viewer.user.id], 1)).statusCode).toBe(200);
      for (const name of names) {
        expect((await read(name, s.privateMeetingId)).isError).toBeFalsy();
      }
      expect((await sharing("private", [], 2)).statusCode).toBe(200);

      await fc.assert(
        fc.asyncProperty(
          fc.constantFrom(...names),
          fc.constantFrom(s.privateMeetingId, s.foreignMeetingId, "reuniao-inexistente"),
          async (name, meetingId) => {
            const denied = await read(name, meetingId);
            expect(denied.isError).toBe(true);
            expect(denied.structuredContent).toBeUndefined();
            expect(denied.content).toEqual([{ type: "text", text: "Reunião Pauta indisponível." }]);
          },
        ),
        { examples: names.map((name) => [name, s.foreignMeetingId]), numRuns: 20 },
      );
    } finally {
      await client.close();
    }
  }, 30_000);

  it("MCP stdio mantém o resultado quando só mudam reuniões sem acesso e bloqueia após remoção do membro", async () => {
    const s = await seedScenario();
    const client = new Client({ name: "pauta-integration", version: "1.0.0" });
    const request = {
      name: "search_meetings",
      arguments: { query: "prazo do contrato", limit: 1 },
    };
    try {
      await client.connect(mcpTransport(s.workspaceId, s.viewer.accessToken));
      await fc.assert(
        fc.asyncProperty(fc.boolean(), fc.integer({ min: 0, max: 60_000 }), async (foreign, ms) => {
          await putMeeting(
            foreign ? s.outsider.accessToken : s.member.accessToken,
            foreign ? s.otherWorkspaceId : s.workspaceId,
            "Reunião fora do escopo",
            foreign ? "workspace" : "private",
            [{ id: createLocalId(), startMs: ms, text: "Prazo do contrato. Prazo do contrato." }],
          );
          const result = await client.callTool(request);
          expect(result.isError).toBeFalsy();
          expect(result.structuredContent).toEqual({
            items: [
              expect.objectContaining({ meetingId: s.openMeetingId, segmentId: "seg-prazo" }),
            ],
          });
        }),
        { numRuns: 20 },
      );

      const removed = await app.inject({
        method: "DELETE",
        url: `/v1/workspaces/${s.workspaceId}/members/${s.viewer.user.id}`,
        headers: { authorization: `Bearer ${s.owner.accessToken}` },
      });
      expect(removed.statusCode).toBe(204);
      const denied = await client.callTool(request);
      expect(denied.isError).toBe(true);
      expect(denied.structuredContent).toBeUndefined();
    } finally {
      await client.close();
    }
  }, 30_000);

  it("encontra o fato do segmento final com timestamp e título da fonte, ignora parcial e não loga conteúdo", async () => {
    const s = await seedScenario();
    const res = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.openMeetingId],
      query: `  Qual é o prazo do contrato? ${QUERY_CANARY}  `,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    const items = res.json().items as Hit[];
    expect(items.map((h) => h.segmentId)).toEqual(["seg-prazo"]);
    expect(items[0]).toEqual({
      meetingId: s.openMeetingId,
      meetingTitle: "Renovação do contrato",
      meetingStartedAt: "2026-12-07T10:00:00.000Z",
      segmentId: "seg-prazo",
      startMs: 65_000,
      endMs: 69_000,
      text: "O prazo do contrato ficou para quinze de março.",
      truncated: false,
    });

    // Pergunta com termos extras ainda recupera pela interseção de lexemas.
    const extra = await search(s.member.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.openMeetingId],
      query: "Quanto foi o orçamento combinado na reunião de ontem?",
    });
    expect((extra.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-orcamento"]);

    const joined = logLines.join("\n");
    expect(joined).not.toContain(QUERY_CANARY);
    expect(joined).not.toContain("prazo");
    expect(joined).not.toContain("contrato");
  });

  it("200 vazio só para escopo autorizado sem resultado; 404 idêntico para inexistente, privada, admin, outro tenant e excluída", async () => {
    const s = await seedScenario();
    const empty = await search(s.member.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.openMeetingId],
      query: "helicóptero amarelo",
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [] });

    const notFound = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [createLocalId()],
      query: "prazo do contrato",
    });
    expect(notFound.statusCode).toBe(404);
    expect(notFound.headers["cache-control"]).toBe("no-store");
    const notFoundBody = notFound.json();

    const cases: Array<[string, string, string]> = [
      // Viewer não lê a privada de outro membro.
      [s.viewer.accessToken, s.workspaceId, s.privateMeetingId],
      // Dona do workspace não tem bypass para reunião privada (Spec 005).
      [s.owner.accessToken, s.workspaceId, s.privateMeetingId],
      // Reunião de outro tenant pelo workspace do ator.
      [s.viewer.accessToken, s.workspaceId, s.foreignMeetingId],
      // Ator sem membership no workspace solicitado.
      [s.outsider.accessToken, s.workspaceId, s.openMeetingId],
      // Reunião existente, mas workspace solicitado diferente.
      [s.outsider.accessToken, s.otherWorkspaceId, s.openMeetingId],
    ];
    for (const [token, workspaceId, meetingId] of cases) {
      const res = await search(token, {
        workspaceId,
        meetingIds: [meetingId],
        query: "prazo do contrato",
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(notFoundBody);
    }

    const del = await app.inject({
      method: "DELETE",
      url: `/v1/meetings/${s.openMeetingId}`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
    });
    expect(del.statusCode).toBe(204);
    const afterDelete = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.openMeetingId],
      query: "prazo do contrato",
    });
    expect(afterDelete.statusCode).toBe(404);
    expect(afterDelete.json()).toEqual(notFoundBody);
  });

  it("compartilhamento explícito libera a busca e a retirada da concessão revoga busca e revalidação", async () => {
    const s = await seedScenario();
    const meetingId = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Compartilhada",
      "private",
      [{ id: "seg-compartilhado", startMs: 9_000, text: "Prazo do contrato compartilhado." }],
    );
    const share = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/sharing`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
      payload: { visibility: "shared", sharedWithUserIds: [s.viewer.user.id], baseRevision: 1 },
    });
    expect(share.statusCode).toBe(200);

    const allowed = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [meetingId],
      query: "prazo do contrato",
    });
    expect((allowed.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-compartilhado"]);
    // A dona do workspace não está na concessão.
    expect(
      (
        await search(s.owner.accessToken, {
          workspaceId: s.workspaceId,
          meetingIds: [meetingId],
          query: "prazo do contrato",
        })
      ).statusCode,
    ).toBe(404);

    const sources = {
      workspaceId: s.workspaceId,
      sources: [{ meetingId, segmentId: "seg-compartilhado" }],
    };
    const ok = await revalidate(s.viewer.accessToken, sources);
    expect(ok.statusCode).toBe(204);
    expect(ok.headers["cache-control"]).toBe("no-store");

    const unshare = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/sharing`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
      payload: { visibility: "private", sharedWithUserIds: [], baseRevision: 2 },
    });
    expect(unshare.statusCode).toBe(200);
    expect((await revalidate(s.viewer.accessToken, sources)).statusCode).toBe(404);
    expect(
      (
        await search(s.viewer.accessToken, {
          workspaceId: s.workspaceId,
          meetingIds: [meetingId],
          query: "prazo do contrato",
        })
      ).statusCode,
    ).toBe(404);
  });

  it("revalidação: 204 só com todas as fontes autorizadas; 404 uniforme para par trocado, parcial, removido do workspace ou purga", async () => {
    const s = await seedScenario();
    const pair = (segmentId: string, meetingId = s.openMeetingId) => ({ meetingId, segmentId });
    const body = (sources: unknown[]) => ({ workspaceId: s.workspaceId, sources });

    expect(
      (await revalidate(s.viewer.accessToken, body([pair("seg-prazo"), pair("seg-orcamento")])))
        .statusCode,
    ).toBe(204);

    const lost = await revalidate(
      s.viewer.accessToken,
      body([pair("seg-prazo"), pair("seg-parcial")]),
    );
    expect(lost.statusCode).toBe(404);
    const lostBody = lost.json();
    for (const sources of [
      [pair("seg-privado", s.openMeetingId)],
      [pair("seg-privado", s.privateMeetingId)],
      [pair("seg-estrangeiro", s.foreignMeetingId)],
      [pair("seg-inexistente")],
    ]) {
      const res = await revalidate(s.viewer.accessToken, body(sources));
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(lostBody);
    }

    // Validação estrita: duplicadas, vazio, acima do teto e campos extras.
    for (const invalid of [
      body([pair("seg-prazo"), pair("seg-prazo")]),
      body([]),
      body(Array.from({ length: 13 }, (_, i) => pair(`seg-${i}`))),
      { ...body([pair("seg-prazo")]), extra: true },
      { workspaceId: "nao-uuid", sources: [pair("seg-prazo")] },
    ]) {
      expect((await revalidate(s.viewer.accessToken, invalid)).statusCode).toBe(400);
    }

    // Remoção do membro: a mesma fonte deixa de ser confirmada.
    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${s.workspaceId}/members/${s.viewer.user.id}`,
      headers: { authorization: `Bearer ${s.owner.accessToken}` },
    });
    expect(remove.statusCode).toBe(204);
    const removed = await revalidate(s.viewer.accessToken, body([pair("seg-prazo")]));
    expect(removed.statusCode).toBe(404);
    expect(removed.json()).toEqual(lostBody);

    // Purga do workspace remove os segmentos por cascata.
    await db.prisma.workspace.delete({ where: { id: s.workspaceId } });
    expect((await revalidate(s.member.accessToken, body([pair("seg-prazo")]))).statusCode).toBe(
      404,
    );
  });

  it("valida o corpo estrito e aplica limites de quantidade, bytes UTF-8 e desempate estável", async () => {
    const s = await seedScenario();
    const base = { workspaceId: s.workspaceId, meetingIds: [s.openMeetingId], query: "prazo" };
    for (const invalid of [
      { ...base, meetingIds: [] },
      { ...base, meetingIds: Array.from({ length: 6 }, () => createLocalId()) },
      { ...base, query: "   " },
      { ...base, query: "a".repeat(501) },
      { ...base, limit: 13 },
      { ...base, limit: 0 },
      { ...base, extra: "x" },
      { ...base, workspaceId: "nao-uuid" },
      { ...base, meetingIds: ["../segredo"] },
    ]) {
      const res = await search(s.member.accessToken, invalid);
      expect(res.statusCode).toBe(400);
      expect(res.headers["cache-control"]).toBe("no-store");
    }
    expect(
      (await app.inject({ method: "POST", url: "/v1/search", payload: base })).statusCode,
    ).toBe(401);

    // 30 trechos empatados: limite padrão 8, máximo 12, desempate por startMs e depois ID.
    const tied = Array.from({ length: 30 }, (_, i) => ({
      id: `seg-empate-${String(i).padStart(2, "0")}`,
      startMs: i < 2 ? 5_000 : 10_000 + i * 1_000,
      text: "Revisar a cláusula de reajuste.",
    }));
    // Envio monotônico por fonte (INV-02), mas com o ID maior primeiro no mesmo startMs.
    const [first, second, ...rest] = tied;
    if (!first || !second) throw new Error("fixture de empate incompleta");
    const tiedMeeting = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Empates",
      "workspace",
      [second, first, ...rest],
    );
    const tiedBase = { workspaceId: s.workspaceId, meetingIds: [tiedMeeting], query: "cláusula" };
    const def = (await search(s.member.accessToken, tiedBase)).json().items as Hit[];
    expect(def.map((h) => h.segmentId)).toEqual([
      "seg-empate-00",
      "seg-empate-01",
      "seg-empate-02",
      "seg-empate-03",
      "seg-empate-04",
      "seg-empate-05",
      "seg-empate-06",
      "seg-empate-07",
    ]);
    const max = (await search(s.member.accessToken, { ...tiedBase, limit: 12 })).json()
      .items as Hit[];
    expect(max).toHaveLength(12);

    // Correspondência completa vem antes de correspondência parcial.
    const rankMeeting = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Ranking",
      "workspace",
      [
        { id: "seg-a-parcial", startMs: 0, text: "A multa foi discutida." },
        { id: "seg-b-completa", startMs: 9_000, text: "A multa rescisória foi aprovada." },
      ],
    );
    const ranked = (
      await search(s.member.accessToken, {
        workspaceId: s.workspaceId,
        meetingIds: [rankMeeting],
        query: "multa rescisória",
      })
    ).json().items as Hit[];
    expect(ranked.map((h) => h.segmentId)).toEqual(["seg-b-completa", "seg-a-parcial"]);

    // Bytes: trecho longo com caracteres multibyte é cortado em fronteira UTF-8.
    const long = `${SEGMENT_CANARY} ${"ação ".repeat(800)}`;
    const longMeeting = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Longa",
      "workspace",
      Array.from({ length: 12 }, (_, i) => ({
        id: `seg-longo-${i}`,
        startMs: i * 1_000,
        text: long,
      })),
    );
    const longHits = (
      await search(s.member.accessToken, {
        workspaceId: s.workspaceId,
        meetingIds: [longMeeting],
        query: SEGMENT_CANARY,
        limit: 12,
      })
    ).json().items as Hit[];
    const encoder = new TextEncoder();
    let total = 0;
    for (const hit of longHits) {
      const bytes = encoder.encode(hit.text).length;
      expect(bytes).toBeLessThanOrEqual(1_200);
      expect(hit.truncated).toBe(true);
      expect(long.startsWith(hit.text)).toBe(true);
      total += bytes;
    }
    expect(longHits.length).toBeGreaterThan(0);
    expect(longHits.length).toBeLessThan(12);
    expect(total).toBeLessThanOrEqual(8_000);
    expect(logLines.join("\n")).not.toContain(SEGMENT_CANARY);
  });

  it("propriedade: adicionar, reordenar ou alterar segmentos inacessíveis não muda os resultados do ator", async () => {
    const s = await seedScenario();
    const request = {
      workspaceId: s.workspaceId,
      meetingIds: [s.openMeetingId],
      query: "prazo do contrato",
      limit: 12,
    };
    const baseline = (await search(s.viewer.accessToken, request)).json();
    const inaccessibleMeetings = [s.privateMeetingId, s.foreignMeetingId];

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            target: fc.constantFrom("private", "foreign", "partial"),
            startMs: fc.integer({ min: 0, max: 200_000 }),
            words: fc.array(fc.constantFrom("prazo", "contrato", "março", "multa", "sigilo"), {
              minLength: 1,
              maxLength: 8,
            }),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        async (extras) => {
          const ids: string[] = [];
          for (const [idx, extra] of extras.entries()) {
            const id = `seg-prop-${idx}-${createLocalId()}`;
            ids.push(id);
            const meetingId =
              extra.target === "private"
                ? s.privateMeetingId
                : extra.target === "foreign"
                  ? s.foreignMeetingId
                  : s.openMeetingId;
            await db.prisma.transcriptSegment.create({
              data: {
                id,
                meetingId,
                startMs: extra.startMs,
                endMs: extra.startMs + 1_000,
                text: extra.words.join(" "),
                source: "microphone",
                // Parciais da reunião autorizada também ficam fora do corpus.
                final: extra.target !== "partial",
              },
            });
          }
          // Altera o texto dos segmentos já existentes das reuniões inacessíveis.
          await db.prisma.transcriptSegment.updateMany({
            where: { meetingId: { in: inaccessibleMeetings } },
            data: { text: "prazo do contrato prazo do contrato" },
          });
          try {
            const res = await search(s.viewer.accessToken, request);
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual(baseline);
          } finally {
            await db.prisma.transcriptSegment.deleteMany({ where: { id: { in: ids } } });
          }
        },
      ),
      { numRuns: 15 },
    );
  });
  /**
   * Fatia 2: duas reuniões autorizadas e várias inacessíveis com termos idênticos.
   * O viewer lê `A` (aberta ao workspace, do membro) e `B` (aberta, da dona); não lê a
   * privada do membro, o outro tenant, nem o workspace paralelo em que também é membro.
   */
  async function seedGlobalScenario() {
    const s = await seedScenario();
    const meetingA = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Reajuste anual",
      "workspace",
      [
        {
          id: "seg-a-reajuste",
          startMs: 12_000,
          text: "A cláusula de reajuste será revista em março.",
        },
        { id: "seg-a-outro", startMs: 20_000, text: "Encerramos a pauta de hoje." },
        {
          id: "seg-a-parcial",
          startMs: 25_000,
          text: "A cláusula de reajuste parcial.",
          final: false,
        },
      ],
    );
    const meetingB = await putMeeting(
      s.owner.accessToken,
      s.workspaceId,
      "Kickoff do fornecedor",
      "workspace",
      [
        {
          id: "seg-b-reajuste",
          startMs: 30_000,
          text: "A cláusula de reajuste fica atrelada ao IPCA.",
        },
      ],
    );
    const hiddenPrivate = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Privada com reajuste",
      "private",
      [{ id: "seg-priv-reajuste", startMs: 1_000, text: "A cláusula de reajuste sigilosa." }],
    );
    const hiddenForeign = await putMeeting(
      s.outsider.accessToken,
      s.otherWorkspaceId,
      "Outro tenant com reajuste",
      "workspace",
      [{ id: "seg-ext-reajuste", startMs: 1_000, text: "A cláusula de reajuste estrangeira." }],
    );
    // Workspace paralelo em que o viewer também é membro: não vaza para o workspace pedido.
    const parallelWorkspaceId = await createWorkspace(s.owner.accessToken, "ws-paralelo");
    await addMember(s.owner.accessToken, parallelWorkspaceId, "leitora@example.com", "viewer");
    const hiddenParallel = await putMeeting(
      s.owner.accessToken,
      parallelWorkspaceId,
      "Paralela com reajuste",
      "workspace",
      [{ id: "seg-par-reajuste", startMs: 1_000, text: "A cláusula de reajuste paralela." }],
    );
    return {
      ...s,
      meetingA,
      meetingB,
      hiddenPrivate,
      hiddenForeign,
      hiddenParallel,
      parallelWorkspaceId,
    };
  }

  it("busca global: só trechos finais das reuniões autorizadas do workspace, com fonte e timestamp, sem logar conteúdo", async () => {
    const s = await seedGlobalScenario();
    const res = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: `cláusula de reajuste ${QUERY_CANARY}`,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect(res.json().items as Hit[]).toEqual([
      {
        meetingId: s.meetingA,
        meetingTitle: "Reajuste anual",
        meetingStartedAt: "2026-12-07T10:00:00.000Z",
        segmentId: "seg-a-reajuste",
        startMs: 12_000,
        endMs: 16_000,
        text: "A cláusula de reajuste será revista em março.",
        truncated: false,
      },
      {
        meetingId: s.meetingB,
        meetingTitle: "Kickoff do fornecedor",
        meetingStartedAt: "2026-12-07T10:00:00.000Z",
        segmentId: "seg-b-reajuste",
        startMs: 30_000,
        endMs: 34_000,
        text: "A cláusula de reajuste fica atrelada ao IPCA.",
        truncated: false,
      },
    ]);

    // A dona do workspace também não lê a privada do membro na busca global.
    const owner = await search(s.owner.accessToken, {
      workspaceId: s.workspaceId,
      query: "cláusula de reajuste",
    });
    expect((owner.json().items as Hit[]).map((h) => h.segmentId)).toEqual([
      "seg-a-reajuste",
      "seg-b-reajuste",
    ]);
    // O autor da privada a encontra.
    const author = await search(s.member.accessToken, {
      workspaceId: s.workspaceId,
      query: "cláusula de reajuste",
    });
    expect((author.json().items as Hit[]).map((h) => h.segmentId)).toEqual([
      "seg-priv-reajuste",
      "seg-a-reajuste",
      "seg-b-reajuste",
    ]);

    const joined = logLines.join("\n");
    expect(joined).not.toContain(QUERY_CANARY);
    expect(joined).not.toContain("reajuste");
  });

  it("busca global: 200 vazio para workspace legível sem resultado e 404 idêntico sem membership atual", async () => {
    const s = await seedGlobalScenario();
    const notFoundBody = (
      await search(s.viewer.accessToken, {
        workspaceId: s.workspaceId,
        meetingIds: [createLocalId()],
        query: "reajuste",
      })
    ).json();

    const empty = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: "helicóptero amarelo",
    });
    expect(empty.statusCode).toBe(200);
    expect(empty.json()).toEqual({ items: [] });

    // Membro de workspace sem nenhuma reunião legível: 200 vazio, nunca 404.
    const lonelyWs = await createWorkspace(s.outsider.accessToken, "ws-vazio");
    const lonely = await search(s.outsider.accessToken, {
      workspaceId: lonelyWs,
      query: "cláusula de reajuste",
    });
    expect(lonely.statusCode).toBe(200);
    expect(lonely.json()).toEqual({ items: [] });

    for (const [token, workspaceId] of [
      // Sem membership no workspace pedido, mesmo com conteúdo correspondente lá.
      [s.outsider.accessToken, s.workspaceId],
      // Workspace inexistente.
      [s.viewer.accessToken, "00000000-0000-7000-8000-00000000dead"],
    ] as const) {
      const res = await search(token, { workspaceId, query: "cláusula de reajuste" });
      expect(res.statusCode).toBe(404);
      expect(res.headers["cache-control"]).toBe("no-store");
      expect(res.json()).toEqual(notFoundBody);
    }

    // Remoção do membro: a busca global passa a 404 uniforme.
    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${s.workspaceId}/members/${s.viewer.user.id}`,
      headers: { authorization: `Bearer ${s.owner.accessToken}` },
    });
    expect(remove.statusCode).toBe(204);
    const removed = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: "cláusula de reajuste",
    });
    expect(removed.statusCode).toBe(404);
    expect(removed.json()).toEqual(notFoundBody);
  });

  it("seleção explícita: várias reuniões autorizadas com dedupe; qualquer reunião fora do alcance gera o mesmo 404 sem resultado parcial", async () => {
    const s = await seedGlobalScenario();
    const both = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.meetingB, s.meetingA, s.meetingB],
      query: "cláusula de reajuste",
    });
    expect(both.statusCode).toBe(200);
    expect((both.json().items as Hit[]).map((h) => [h.meetingId, h.segmentId])).toEqual([
      [s.meetingA, "seg-a-reajuste"],
      [s.meetingB, "seg-b-reajuste"],
    ]);
    // Seleção de uma reunião continua restrita a ela (contrato da Fatia 1).
    const onlyB = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.meetingB],
      query: "cláusula de reajuste",
    });
    expect((onlyB.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-b-reajuste"]);

    const notFoundBody = (
      await search(s.viewer.accessToken, {
        workspaceId: s.workspaceId,
        meetingIds: [createLocalId()],
        query: "reajuste",
      })
    ).json();

    const deleted = await putMeeting(s.member.accessToken, s.workspaceId, "Excluída", "workspace", [
      { id: "seg-del-reajuste", startMs: 0, text: "A cláusula de reajuste excluída." },
    ]);
    const del = await app.inject({
      method: "DELETE",
      url: `/v1/meetings/${deleted}`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
    });
    expect(del.statusCode).toBe(204);

    for (const intruder of [
      s.hiddenPrivate,
      s.hiddenForeign,
      s.hiddenParallel,
      deleted,
      createLocalId(),
    ]) {
      const res = await search(s.viewer.accessToken, {
        workspaceId: s.workspaceId,
        meetingIds: [s.meetingA, intruder, s.meetingB],
        query: "cláusula de reajuste",
      });
      expect(res.statusCode).toBe(404);
      expect(res.json()).toEqual(notFoundBody);
    }

    // A revalidação de um turno com fontes das duas reuniões confirma o conjunto inteiro.
    const sources = {
      workspaceId: s.workspaceId,
      sources: [
        { meetingId: s.meetingA, segmentId: "seg-a-reajuste" },
        { meetingId: s.meetingB, segmentId: "seg-b-reajuste" },
      ],
    };
    expect((await revalidate(s.viewer.accessToken, sources)).statusCode).toBe(204);
    // Fechar B para privada revoga o conjunto inteiro, mesmo com A ainda legível.
    const close = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${s.meetingB}/sharing`,
      headers: { authorization: `Bearer ${s.owner.accessToken}` },
      payload: { visibility: "private", sharedWithUserIds: [], baseRevision: 1 },
    });
    expect(close.statusCode).toBe(200);
    expect((await revalidate(s.viewer.accessToken, sources)).statusCode).toBe(404);
    const afterClose = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: "cláusula de reajuste",
    });
    expect((afterClose.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-a-reajuste"]);
  });

  it("busca global aplica limite após autorização com desempate estável entre reuniões", async () => {
    const s = await seedGlobalScenario();
    // Mesmo startMs e mesmo texto em duas reuniões: desempate pelo ID do segmento.
    const tieA = await putMeeting(s.member.accessToken, s.workspaceId, "Empate A", "workspace", [
      { id: "seg-tie-b", startMs: 5_000, text: "Multa contratual confirmada." },
    ]);
    const tieB = await putMeeting(s.owner.accessToken, s.workspaceId, "Empate B", "workspace", [
      { id: "seg-tie-a", startMs: 5_000, text: "Multa contratual confirmada." },
    ]);
    // Trechos inacessíveis mais bem pontuados não ocupam vagas do limite.
    await putMeeting(s.member.accessToken, s.workspaceId, "Privada multa", "private", [
      { id: "seg-tie-0-priv", startMs: 0, text: "Multa contratual multa contratual." },
    ]);
    const res = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: "multa contratual",
      limit: 2,
    });
    expect((res.json().items as Hit[]).map((h) => [h.meetingId, h.segmentId])).toEqual([
      [tieB, "seg-tie-a"],
      [tieA, "seg-tie-b"],
    ]);
    const one = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: "multa contratual",
      limit: 1,
    });
    expect((one.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-tie-a"]);
  });

  it("propriedade: na busca global sob limite, conteúdo invisível ao ator nunca muda os resultados", async () => {
    const s = await seedGlobalScenario();
    const request = { workspaceId: s.workspaceId, query: "cláusula de reajuste", limit: 2 };
    const baseline = (await search(s.viewer.accessToken, request)).json();
    expect((baseline.items as Hit[]).map((h) => h.segmentId)).toEqual([
      "seg-a-reajuste",
      "seg-b-reajuste",
    ]);
    const invisible = [s.hiddenPrivate, s.hiddenForeign, s.hiddenParallel];

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            target: fc.constantFrom("private", "foreign", "parallel", "partial"),
            startMs: fc.integer({ min: 0, max: 200_000 }),
            words: fc.array(fc.constantFrom("cláusula", "reajuste", "de", "março", "IPCA"), {
              minLength: 1,
              maxLength: 8,
            }),
          }),
          { minLength: 1, maxLength: 10 },
        ),
        async (extras) => {
          const ids: string[] = [];
          for (const [idx, extra] of extras.entries()) {
            const id = `seg-gprop-${idx}-${createLocalId()}`;
            ids.push(id);
            const meetingId =
              extra.target === "private"
                ? s.hiddenPrivate
                : extra.target === "foreign"
                  ? s.hiddenForeign
                  : extra.target === "parallel"
                    ? s.hiddenParallel
                    : s.meetingA;
            await db.prisma.transcriptSegment.create({
              data: {
                id,
                meetingId,
                startMs: extra.startMs,
                endMs: extra.startMs + 1_000,
                text: extra.words.join(" "),
                source: "microphone",
                final: extra.target !== "partial",
              },
            });
          }
          await db.prisma.transcriptSegment.updateMany({
            where: { meetingId: { in: invisible } },
            data: { text: "cláusula de reajuste cláusula de reajuste" },
          });
          try {
            const res = await search(s.viewer.accessToken, request);
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual(baseline);
          } finally {
            await db.prisma.transcriptSegment.deleteMany({ where: { id: { in: ids } } });
          }
        },
      ),
      { numRuns: 15 },
    );
  });
});
