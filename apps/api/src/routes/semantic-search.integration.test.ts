import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import {
  assertDisposableDatabaseUrl,
  createDatabaseClient,
  type DatabaseHandle,
} from "@pauta/database";
import { createLocalId, EMBEDDING_MODEL_VERSION } from "@pauta/shared";
import fc from "fast-check";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ApiConfig } from "../config.ts";
import type { EmbeddingProvider } from "../lib/embeddings.ts";
import { LocalOnnxEmbeddingProvider } from "../lib/local-onnx-embedding.ts";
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
const QUERY_CANARY = "jabuticabacanario";
const SEGMENT_CANARY = "pitangueiracanario";

const DIM = 384;

/** Vetor unitário na direção `axis` (com mistura opcional para cossenos conhecidos). */
function axis(i: number, mix?: { other: number; cos: number }): number[] {
  const v = new Array<number>(DIM).fill(0);
  if (!mix) {
    v[i] = 1;
    return v;
  }
  v[i] = mix.cos;
  v[mix.other] = Math.sqrt(1 - mix.cos * mix.cos);
  return v;
}

function vectorLiteral(values: number[]): string {
  return `[${values.join(",")}]`;
}

/**
 * Provedor determinístico: textos registrados recebem o vetor da fixture; os demais, um
 * eixo próprio (300–383) derivado do texto, quase ortogonal aos eixos usados nos cenários.
 * Permite falhar, bloquear numa barreira e contar chamadas.
 */
class FixtureEmbeddingProvider implements EmbeddingProvider {
  readonly modelVersion = EMBEDDING_MODEL_VERSION;
  readonly vectors = new Map<string, number[]>();
  calls = 0;
  embeddedTexts: string[] = [];
  fail = false;
  private gate: Promise<void> | null = null;
  private release: (() => void) | null = null;
  private entered: (() => void) | null = null;

  async embed(texts: readonly string[]): Promise<number[][]> {
    this.calls++;
    this.entered?.();
    if (this.gate) await this.gate;
    if (this.fail) throw new Error(`falha sintética ${SEGMENT_CANARY}`);
    this.embeddedTexts.push(...texts);
    return texts.map((t) => {
      const known = this.vectors.get(t);
      if (known) return known;
      let h = 0;
      for (const ch of t) h = (h * 31 + (ch.codePointAt(0) ?? 0)) >>> 0;
      return axis(300 + (h % 84));
    });
  }

  /** Bloqueia a próxima inferência; devolve a espera pela entrada e a liberação. */
  hold(): { entered: Promise<void>; release: () => void } {
    const entered = new Promise<void>((r) => {
      this.entered = r;
    });
    this.gate = new Promise<void>((r) => {
      this.release = r;
    });
    return {
      entered,
      release: () => {
        this.gate = null;
        this.entered = null;
        this.release?.();
      },
    };
  }
}

interface Hit {
  meetingId: string;
  segmentId: string;
  startMs: number;
  text: string;
}

describe("@pauta/api (PostgreSQL integration — busca semântica e índices, Spec 006 Fatia 3)", () => {
  let db: DatabaseHandle;
  let app: FastifyInstance;
  let textOnly: FastifyInstance;
  let provider: FixtureEmbeddingProvider;
  let logLines: string[];

  beforeAll(async () => {
    db = createDatabaseClient(TEST_CONFIG.databaseUrl);
    logLines = [];
    provider = new FixtureEmbeddingProvider();
    app = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      logSink: (line) => logLines.push(line),
      embeddingProvider: provider,
    });
    textOnly = buildServer({ prisma: db.prisma, config: TEST_CONFIG, logSink: () => {} });
    await app.ready();
    await textOnly.ready();
  });

  beforeEach(async () => {
    await app.embeddingIndexer?.whenIdle();
    logLines.length = 0;
    provider.vectors.clear();
    provider.fail = false;
    provider.calls = 0;
    provider.embeddedTexts = [];
    await db.prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "audit_logs", "action_items", "decisions", "summary_versions", "notes",
        "capture_gaps", "segment_embeddings", "transcript_segments", "meeting_shares",
        "deleted_meeting_tombstones", "meetings", "memberships", "workspaces",
        "auth_sessions", "users"
      CASCADE
    `);
  });

  afterAll(async () => {
    await app.close();
    await textOnly.close();
    await db.disconnect();
  });

  const indexer = () => {
    const value = app.embeddingIndexer;
    if (!value) throw new Error("indexador ausente com provedor configurado");
    return value;
  };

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
      const seg = await putSegments(token, id, segments);
      expect(seg.statusCode).toBe(200);
    }
    return id;
  }

  function putSegments(
    token: string,
    meetingId: string,
    segments: Array<{ id: string; startMs: number; text: string; final?: boolean }>,
  ) {
    return app.inject({
      method: "PUT",
      url: `/v1/meetings/${meetingId}/segments`,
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
  }

  function search(token: string, payload: Record<string, unknown>, server = app) {
    return server.inject({
      method: "POST",
      url: "/v1/search",
      headers: { authorization: `Bearer ${token}` },
      payload,
    });
  }

  async function vectorRows(): Promise<Array<{ segment_id: string; model_version: string }>> {
    return db.prisma.$queryRaw`
      SELECT segment_id, model_version FROM segment_embeddings ORDER BY segment_id, model_version
    `;
  }

  /** Grava um vetor arbitrário direto no banco (simula derivado gerado antes de revogação). */
  async function plantVector(segmentId: string, values: number[]) {
    await db.prisma.$executeRaw`
      INSERT INTO segment_embeddings (segment_id, model_version, embedding, content_sha256)
      SELECT s.id, ${EMBEDDING_MODEL_VERSION}, ${vectorLiteral(values)}::vector,
             encode(sha256(convert_to(s.text, 'UTF8')), 'hex')
      FROM transcript_segments s WHERE s.id = ${segmentId}
      ON CONFLICT (segment_id, model_version)
      DO UPDATE SET embedding = EXCLUDED.embedding, content_sha256 = EXCLUDED.content_sha256
    `;
  }

  const PRAZO = "O prazo do contrato ficou para quinze de março.";
  const PARAFRASE = "Quando vence o acordo?";

  /** Dona, membro e leitora num workspace; externo em outro tenant. */
  async function seedScenario() {
    const owner = await setupUser("dona@example.com", "Dona");
    const member = await setupUser("membro@example.com", "Membro");
    const viewer = await setupUser("leitora@example.com", "Leitora");
    const outsider = await setupUser("externo@example.com", "Externo");
    const workspaceId = await createWorkspace(owner.accessToken, "ws-semantica");
    const otherWorkspaceId = await createWorkspace(outsider.accessToken, "ws-outro");
    await addMember(owner.accessToken, workspaceId, "membro@example.com", "member");
    await addMember(owner.accessToken, workspaceId, "leitora@example.com", "viewer");
    provider.vectors.set(PRAZO, axis(1));
    provider.vectors.set(PARAFRASE, axis(1, { other: 2, cos: 0.8 }));
    const openMeetingId = await putMeeting(
      member.accessToken,
      workspaceId,
      "Renovação",
      "workspace",
      [
        { id: "seg-abertura", startMs: 0, text: "Bom dia a todos, vamos começar." },
        { id: "seg-prazo", startMs: 65_000, text: PRAZO },
        { id: "seg-parcial", startMs: 70_000, text: "Rascunho do acordo parcial.", final: false },
      ],
    );
    await indexer().whenIdle();
    return { owner, member, viewer, outsider, workspaceId, otherWorkspaceId, openMeetingId };
  }

  it("paráfrase sem termo em comum é recuperada pela busca semântica; o servidor só textual não a encontra", async () => {
    const s = await seedScenario();
    // Só segmentos finais foram vetorizados; nenhum texto ou título na relação vetorial.
    expect((await vectorRows()).map((r) => r.segment_id)).toEqual(["seg-abertura", "seg-prazo"]);
    expect(provider.embeddedTexts).not.toContain("Rascunho do acordo parcial.");

    const res = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: PARAFRASE,
    });
    expect(res.statusCode).toBe(200);
    expect(res.headers["cache-control"]).toBe("no-store");
    expect((res.json().items as Hit[]).map((h) => [h.segmentId, h.startMs, h.text])).toEqual([
      ["seg-prazo", 65_000, PRAZO],
    ]);
    const plain = await search(
      s.viewer.accessToken,
      { workspaceId: s.workspaceId, query: PARAFRASE },
      textOnly,
    );
    expect(plain.json()).toEqual({ items: [] });

    // Seleção explícita segue a mesma regra.
    const selected = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [s.openMeetingId],
      query: PARAFRASE,
    });
    expect((selected.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-prazo"]);
  });

  it("consulta sem evidência: vetor ortogonal ou abaixo do limiar devolve lista vazia", async () => {
    const s = await seedScenario();
    provider.vectors.set("Receita de bolo de fubá", axis(40));
    provider.vectors.set("Pergunta vagamente parecida", axis(1, { other: 41, cos: 0.2 }));
    for (const query of ["Receita de bolo de fubá", "Pergunta vagamente parecida"]) {
      const res = await search(s.viewer.accessToken, { workspaceId: s.workspaceId, query });
      expect(res.statusCode).toBe(200);
      expect(res.json()).toEqual({ items: [] });
    }
  });

  it("fusão: trecho com evidência textual e semântica vem antes; empates terminam em startMs e ID", async () => {
    const s = await seedScenario();
    const QUERY = "multa rescisória";
    provider.vectors.set(QUERY, axis(10));
    provider.vectors.set("A multa rescisória foi aprovada.", axis(10));
    provider.vectors.set("Penalidade por quebra antecipada.", axis(10, { other: 11, cos: 0.9 }));
    provider.vectors.set("Penalidade por saída antes do prazo.", axis(10, { other: 12, cos: 0.9 }));
    const meetingId = await putMeeting(s.member.accessToken, s.workspaceId, "Fusão", "workspace", [
      // Só texto (vetor sem relação).
      { id: "seg-f-texto", startMs: 1_000, text: "A multa foi discutida." },
      // Texto e semântica: primeiro lugar.
      { id: "seg-f-ambos", startMs: 9_000, text: "A multa rescisória foi aprovada." },
      // Só semântica, mesmo cosseno e mesmo startMs: desempate pelo ID.
      { id: "seg-f-sem-b", startMs: 20_000, text: "Penalidade por quebra antecipada." },
      { id: "seg-f-sem-a", startMs: 20_000, text: "Penalidade por saída antes do prazo." },
    ]);
    await indexer().whenIdle();
    const res = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [meetingId],
      query: QUERY,
    });
    // RRF (k = 60): ambos = 1/61 + 1/61; texto (rank 2) = 1/62; semânticos (rank 2 e 3) = 1/62 e 1/63.
    // "seg-f-texto" e "seg-f-sem-a" empatam em 1/62 e o menor startMs vence.
    expect((res.json().items as Hit[]).map((h) => h.segmentId)).toEqual([
      "seg-f-ambos",
      "seg-f-texto",
      "seg-f-sem-a",
      "seg-f-sem-b",
    ]);
    const limited = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      meetingIds: [meetingId],
      query: QUERY,
      limit: 2,
    });
    expect((limited.json().items as Hit[]).map((h) => h.segmentId)).toEqual([
      "seg-f-ambos",
      "seg-f-texto",
    ]);
  });

  it("propriedade: só semântica, a ordem segue cosseno, startMs e ID, independente da ordem de gravação", async () => {
    const s = await seedScenario();
    const QUERY = "consulta só semântica";
    provider.vectors.set(QUERY, axis(20));
    const meetingId = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Ordem",
      "workspace",
      [],
    );
    await fc.assert(
      fc.asyncProperty(
        fc.uniqueArray(
          fc.record({
            id: fc.stringMatching(/^seg-o-[a-z]{1,4}$/),
            startMs: fc.constantFrom(1_000, 2_000, 3_000),
            cos: fc.constantFrom(0.95, 0.8, 0.8, 0.5, 0.1),
          }),
          { minLength: 1, maxLength: 12, selector: (r) => r.id },
        ),
        fc.integer({ min: 1, max: 12 }),
        async (segments, limit) => {
          await db.prisma.transcriptSegment.createMany({
            data: segments.map((seg) => ({
              id: seg.id,
              meetingId,
              startMs: seg.startMs,
              endMs: seg.startMs + 500,
              text: `trecho ${seg.id}`,
              source: "microphone",
            })),
          });
          try {
            for (const seg of segments) {
              await plantVector(seg.id, axis(20, { other: 21, cos: seg.cos }));
            }
            const expected = [...segments]
              .filter((seg) => seg.cos >= 0.35)
              .sort(
                (a, b) =>
                  b.cos - a.cos ||
                  a.startMs - b.startMs ||
                  (a.id < b.id ? -1 : a.id > b.id ? 1 : 0),
              )
              .slice(0, limit)
              .map((seg) => seg.id);
            const res = await search(s.viewer.accessToken, {
              workspaceId: s.workspaceId,
              meetingIds: [meetingId],
              query: QUERY,
              limit,
            });
            expect((res.json().items as Hit[]).map((h) => h.segmentId)).toEqual(expected);
          } finally {
            await db.prisma.transcriptSegment.deleteMany({ where: { meetingId } });
          }
        },
      ),
      { numRuns: 20 },
    );
  });

  it("propriedade: vetores com cosseno 1,0 em outro tenant, privada de terceiro, workspace paralelo e parciais nunca mudam os hits", async () => {
    const s = await seedScenario();
    const hiddenPrivate = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Privada",
      "private",
      [{ id: "seg-h-privado", startMs: 0, text: "Assunto privado." }],
    );
    const hiddenForeign = await putMeeting(
      s.outsider.accessToken,
      s.otherWorkspaceId,
      "Tenant",
      "workspace",
      [{ id: "seg-h-tenant", startMs: 0, text: "Assunto de outro tenant." }],
    );
    const parallel = await createWorkspace(s.owner.accessToken, "ws-paralelo");
    await addMember(s.owner.accessToken, parallel, "leitora@example.com", "viewer");
    const hiddenParallel = await putMeeting(
      s.owner.accessToken,
      parallel,
      "Paralela",
      "workspace",
      [{ id: "seg-h-paralelo", startMs: 0, text: "Assunto paralelo." }],
    );
    await indexer().whenIdle();
    const request = { workspaceId: s.workspaceId, query: PARAFRASE, limit: 1 };
    const baseline = (await search(s.viewer.accessToken, request)).json();
    expect((baseline.items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-prazo"]);
    const query = axis(1, { other: 2, cos: 0.8 });

    await fc.assert(
      fc.asyncProperty(
        fc.array(
          fc.record({
            target: fc.constantFrom("private", "foreign", "parallel", "partial"),
            startMs: fc.integer({ min: 0, max: 200_000 }),
          }),
          { minLength: 1, maxLength: 8 },
        ),
        async (extras) => {
          const ids: string[] = [];
          for (const [idx, extra] of extras.entries()) {
            const id = `seg-hprop-${idx}-${createLocalId()}`;
            ids.push(id);
            const meetingId =
              extra.target === "private"
                ? hiddenPrivate
                : extra.target === "foreign"
                  ? hiddenForeign
                  : extra.target === "parallel"
                    ? hiddenParallel
                    : s.openMeetingId;
            await db.prisma.transcriptSegment.create({
              data: {
                id,
                meetingId,
                startMs: extra.startMs,
                endMs: extra.startMs + 1_000,
                text: `${PARAFRASE} ${PRAZO}`,
                source: "microphone",
                final: extra.target !== "partial",
              },
            });
            // Similaridade cosseno 1,0 com a consulta: venceria qualquer ranking global.
            await plantVector(id, query);
          }
          for (const hidden of ["seg-h-privado", "seg-h-tenant", "seg-h-paralelo"]) {
            await plantVector(hidden, query);
          }
          try {
            const res = await search(s.viewer.accessToken, request);
            expect(res.statusCode).toBe(200);
            expect(res.json()).toEqual(baseline);
          } finally {
            await db.prisma.transcriptSegment.deleteMany({ where: { id: { in: ids } } });
          }
        },
      ),
      { numRuns: 12 },
    );
  });

  it("compartilhamento revogado e membro removido: vetores gerados antes não reabrem o acesso", async () => {
    const s = await seedScenario();
    provider.vectors.set("Cláusula confidencial do parceiro.", axis(1));
    const sharedMeeting = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Compartilhada",
      "private",
      [{ id: "seg-compartilhado", startMs: 5_000, text: "Cláusula confidencial do parceiro." }],
    );
    await indexer().whenIdle();
    const share = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${sharedMeeting}/sharing`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
      payload: { visibility: "shared", sharedWithUserIds: [s.viewer.user.id], baseRevision: 1 },
    });
    expect(share.statusCode).toBe(200);
    const before = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: PARAFRASE,
    });
    expect((before.json().items as Hit[]).map((h) => h.segmentId).sort()).toEqual([
      "seg-compartilhado",
      "seg-prazo",
    ]);

    const unshare = await app.inject({
      method: "PUT",
      url: `/v1/meetings/${sharedMeeting}/sharing`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
      payload: { visibility: "private", sharedWithUserIds: [], baseRevision: 2 },
    });
    expect(unshare.statusCode).toBe(200);
    // O vetor continua existindo, mas a autorização vem antes da distância.
    expect((await vectorRows()).map((r) => r.segment_id)).toContain("seg-compartilhado");
    const after = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: PARAFRASE,
    });
    expect((after.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-prazo"]);

    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${s.workspaceId}/members/${s.viewer.user.id}`,
      headers: { authorization: `Bearer ${s.owner.accessToken}` },
    });
    expect(remove.statusCode).toBe(204);
    const removed = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: PARAFRASE,
    });
    expect(removed.statusCode).toBe(404);
  });

  it("backfill e indexação são reexecutáveis: não duplicam vetores nem recriam derivados de conteúdo apagado", async () => {
    const s = await seedScenario();
    const first = await vectorRows();
    expect(first).toHaveLength(2);
    provider.calls = 0;
    const rerun = await indexer().backfill();
    expect(rerun).toMatchObject({ indexed: 0, failed: 0 });
    expect(provider.calls).toBe(0);
    expect(await vectorRows()).toEqual(first);

    // Vetores apagados (ex.: troca de modelo) são reconstituídos uma única vez.
    await db.prisma.$executeRaw`DELETE FROM segment_embeddings`;
    expect(await indexer().backfill()).toMatchObject({ indexed: 2, failed: 0 });
    expect(await indexer().backfill()).toMatchObject({ indexed: 0, failed: 0 });
    expect(await vectorRows()).toEqual(first);

    // Lotes limitados: muitos segmentos passam em lotes, cada inferência com no máximo o teto.
    const many = Array.from({ length: 70 }, (_, i) => ({
      id: `seg-lote-${String(i).padStart(2, "0")}`,
      startMs: i * 1_000,
      text: `Trecho sintético ${i}.`,
    }));
    provider.calls = 0;
    const big = await putMeeting(s.member.accessToken, s.workspaceId, "Lote", "workspace", many);
    await indexer().whenIdle();
    expect((await vectorRows()).length).toBe(72);
    expect(provider.calls).toBeGreaterThanOrEqual(3);

    // Conteúdo apagado não volta: excluir e reexecutar não recria derivados.
    const del = await app.inject({
      method: "DELETE",
      url: `/v1/meetings/${big}`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
    });
    expect(del.statusCode).toBe(204);
    expect(await indexer().backfill()).toMatchObject({ indexed: 0 });
    expect((await vectorRows()).map((r) => r.segment_id)).toEqual(["seg-abertura", "seg-prazo"]);
  });

  it("falha de inferência não apaga transcrição, não falha o sync, mantém a busca textual e não loga conteúdo", async () => {
    const s = await seedScenario();
    provider.fail = true;
    const meetingId = await putMeeting(s.member.accessToken, s.workspaceId, "Falha", "workspace", [
      { id: "seg-falha", startMs: 3_000, text: `Orçamento ${SEGMENT_CANARY} aprovado.` },
    ]);
    await indexer().whenIdle();
    expect((await vectorRows()).map((r) => r.segment_id)).not.toContain("seg-falha");
    expect(await db.prisma.transcriptSegment.count({ where: { meetingId } })).toBe(1);

    // A consulta também falha na vetorização: a resposta cai para a busca textual.
    const res = await search(s.viewer.accessToken, {
      workspaceId: s.workspaceId,
      query: `${SEGMENT_CANARY} ${QUERY_CANARY}`,
    });
    expect(res.statusCode).toBe(200);
    expect((res.json().items as Hit[]).map((h) => h.segmentId)).toEqual(["seg-falha"]);

    const joined = logLines.join("\n");
    expect(joined).toContain("embedding.index.failed");
    expect(joined).toContain("search.semantic.unavailable");
    expect(joined).not.toContain(SEGMENT_CANARY);
    expect(joined).not.toContain(QUERY_CANARY);
    expect(joined).not.toContain("Orçamento");
    expect(joined).not.toMatch(/\[\s*-?\d+(\.\d+)?(,\s*-?\d+(\.\d+)?){10,}/);

    // Recuperado o provedor, a reexecução preenche o que ficou pendente.
    provider.fail = false;
    expect(await indexer().backfill()).toMatchObject({ indexed: 1, failed: 0 });
    expect((await vectorRows()).map((r) => r.segment_id)).toContain("seg-falha");
  });

  it("corrida: excluir a reunião durante a inferência não deixa vetor órfão e o DELETE não espera a CPU", async () => {
    const s = await seedScenario();
    const meetingId = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Corrida",
      "workspace",
      [],
    );
    const held = provider.hold();
    const sync = await putSegments(s.member.accessToken, meetingId, [
      { id: "seg-corrida", startMs: 0, text: "Trecho em indexação." },
    ]);
    expect(sync.statusCode).toBe(200);
    await held.entered;
    // Nenhum lock fica retido durante a inferência: o DELETE conclui com a CPU bloqueada.
    const del = await app.inject({
      method: "DELETE",
      url: `/v1/meetings/${meetingId}`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
    });
    expect(del.statusCode).toBe(204);
    held.release();
    await indexer().whenIdle();
    expect((await vectorRows()).map((r) => r.segment_id)).toEqual(["seg-abertura", "seg-prazo"]);
    const orphans = await db.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM segment_embeddings se
      LEFT JOIN transcript_segments s ON s.id = se.segment_id WHERE s.id IS NULL
    `;
    expect(orphans[0]?.n).toBe(0);
  });

  it("cascata: exclusão explícita e purga do workspace removem os vetores", async () => {
    const s = await seedScenario();
    const purged = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Privada do membro",
      "private",
      [{ id: "seg-purga", startMs: 0, text: "Trecho da purga." }],
    );
    await indexer().whenIdle();
    expect((await vectorRows()).map((r) => r.segment_id)).toEqual([
      "seg-abertura",
      "seg-prazo",
      "seg-purga",
    ]);

    const del = await app.inject({
      method: "DELETE",
      url: `/v1/meetings/${s.openMeetingId}`,
      headers: { authorization: `Bearer ${s.member.accessToken}` },
    });
    expect(del.statusCode).toBe(204);
    expect((await vectorRows()).map((r) => r.segment_id)).toEqual(["seg-purga"]);

    // Remover o autor da privada deixa a reunião sem leitores: a purga leva os vetores.
    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${s.workspaceId}/members/${s.member.user.id}`,
      headers: { authorization: `Bearer ${s.owner.accessToken}` },
    });
    expect(remove.statusCode).toBe(204);
    expect(await db.prisma.meeting.count({ where: { id: purged } })).toBe(0);
    expect(await vectorRows()).toEqual([]);
  });

  it("corrida: purga do workspace durante a inferência não deixa vetor órfão nem trava a remoção", async () => {
    const s = await seedScenario();
    const meetingId = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Privada em purga concorrente",
      "private",
      [],
    );
    const held = provider.hold();
    const sync = await putSegments(s.member.accessToken, meetingId, [
      { id: "seg-purga-corrida", startMs: 0, text: "Trecho privado durante remoção de membro." },
    ]);
    expect(sync.statusCode).toBe(200);
    await held.entered;

    const remove = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${s.workspaceId}/members/${s.member.user.id}`,
      headers: { authorization: `Bearer ${s.owner.accessToken}` },
    });
    expect(remove.statusCode).toBe(204);
    held.release();
    await indexer().whenIdle();

    expect(await db.prisma.meeting.count({ where: { id: meetingId } })).toBe(0);
    expect((await vectorRows()).map((r) => r.segment_id)).toEqual(["seg-abertura", "seg-prazo"]);
  });

  it("não vetoriza a consulta quando o ator não tem acesso ao workspace ou à seleção", async () => {
    const s = await seedScenario();
    const privateMeetingId = await putMeeting(
      s.member.accessToken,
      s.workspaceId,
      "Privada inacessível ao viewer",
      "private",
      [{ id: "seg-priv-precheck", startMs: 0, text: "Trecho privado." }],
    );
    let embedCalls = 0;
    const countingProvider: EmbeddingProvider = {
      modelVersion: provider.modelVersion,
      async embed(texts) {
        embedCalls += 1;
        return provider.embed(texts);
      },
    };
    const isolated = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      embeddingProvider: countingProvider,
      logSink: () => {},
    });
    await isolated.ready();
    try {
      const foreignWs = await isolated.inject({
        method: "POST",
        url: "/v1/search",
        headers: { authorization: `Bearer ${s.outsider.accessToken}` },
        payload: { workspaceId: s.workspaceId, query: "prazo" },
      });
      expect(foreignWs.statusCode).toBe(404);
      expect(embedCalls).toBe(0);

      const inaccessibleSelection = await isolated.inject({
        method: "POST",
        url: "/v1/search",
        headers: { authorization: `Bearer ${s.viewer.accessToken}` },
        payload: {
          workspaceId: s.workspaceId,
          meetingIds: [s.openMeetingId, privateMeetingId],
          query: "prazo",
        },
      });
      expect(inaccessibleSelection.statusCode).toBe(404);
      expect(embedCalls).toBe(0);
    } finally {
      await isolated.close();
    }
  });

  it("app.close() drena o indexador antes de fechar o provedor e falha no logSink não gera unhandledRejection", async () => {
    const s = await seedScenario();
    const events: string[] = [];
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => rejections.push(reason);
    process.on("unhandledRejection", onUnhandled);

    const flakyProvider: EmbeddingProvider = {
      modelVersion: provider.modelVersion,
      async embed() {
        events.push("embed:start");
        await new Promise((r) => setTimeout(r, 25));
        events.push("embed:fail");
        throw new Error("falha simulada de inferência");
      },
      async close() {
        events.push("provider:close");
      },
    };

    const isolated = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      embeddingProvider: flakyProvider,
      logSink: () => {
        throw new Error("falha simulada no destino de log");
      },
    });
    await isolated.ready();
    try {
      const mId = createLocalId();
      await db.prisma.meeting.create({
        data: {
          id: mId,
          workspaceId: s.workspaceId,
          ownerId: s.member.user.id,
          title: "Teste shutdown",
          visibility: "workspace",
          status: "transcribed",
          startedAt: new Date("2026-12-07T10:00:00.000Z"),
        },
      });
      await db.prisma.transcriptSegment.create({
        data: {
          id: "seg-shutdown",
          meetingId: mId,
          startMs: 0,
          endMs: 1_000,
          text: "Segmento para testar shutdown e logSink.",
          source: "microphone",
          final: true,
        },
      });

      isolated.embeddingIndexer?.schedule(mId);
      await new Promise((r) => setTimeout(r, 5));
      await isolated.close();
      await new Promise((r) => setTimeout(r, 20));

      expect(events).toEqual(["embed:start", "embed:fail", "provider:close"]);
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("app.close() aguarda backfill() em andamento antes de fechar o provedor", async () => {
    const s = await seedScenario();
    const events: string[] = [];
    let releaseEmbed!: () => void;
    let enteredEmbed!: () => void;
    const embedEntered = new Promise<void>((r) => {
      enteredEmbed = r;
    });
    const embedGate = new Promise<void>((r) => {
      releaseEmbed = r;
    });

    const slowProvider: EmbeddingProvider = {
      modelVersion: provider.modelVersion,
      async embed(texts) {
        events.push("backfill:embed:start");
        enteredEmbed();
        await embedGate;
        events.push("backfill:embed:end");
        return provider.embed(texts);
      },
      async close() {
        events.push("provider:close");
      },
    };

    const isolated = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      embeddingProvider: slowProvider,
      logSink: () => {},
    });
    await isolated.ready();
    const mId = createLocalId();
    await db.prisma.meeting.create({
      data: {
        id: mId,
        workspaceId: s.workspaceId,
        ownerId: s.member.user.id,
        title: "Teste backfill close",
        visibility: "workspace",
        status: "transcribed",
        startedAt: new Date("2026-12-07T10:00:00.000Z"),
      },
    });
    await db.prisma.transcriptSegment.create({
      data: {
        id: "seg-backfill-close",
        meetingId: mId,
        startMs: 0,
        endMs: 1_000,
        text: "Segmento para testar backfill durante close.",
        source: "microphone",
        final: true,
      },
    });

    const backfillPromise = isolated.embeddingIndexer?.backfill();
    await embedEntered;
    const closePromise = isolated.close();
    // Enquanto backfill está na inferência, provider.close() ainda não pode ter sido chamado.
    await new Promise((r) => setTimeout(r, 20));
    expect(events).toEqual(["backfill:embed:start"]);

    releaseEmbed();
    await Promise.all([backfillPromise, closePromise]);
    expect(events).toEqual(["backfill:embed:start", "backfill:embed:end", "provider:close"]);
  });

  it("whenIdle() no mesmo turno aguarda backfill(), serializa dois backfills simultâneos e não gera unhandledRejection", async () => {
    const s = await seedScenario();
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let inFlight = 0;
      let maxInFlight = 0;
      let embedCalls = 0;
      let releaseFirst!: () => void;
      let enteredFirst!: () => void;
      const firstEntered = new Promise<void>((r) => {
        enteredFirst = r;
      });
      const firstGate = new Promise<void>((r) => {
        releaseFirst = r;
      });

      const gatedProvider: EmbeddingProvider = {
        modelVersion: provider.modelVersion,
        async embed(texts) {
          embedCalls += 1;
          inFlight += 1;
          maxInFlight = Math.max(maxInFlight, inFlight);
          try {
            if (embedCalls === 1) {
              enteredFirst();
              await firstGate;
            }
            return await provider.embed(texts);
          } finally {
            inFlight -= 1;
          }
        },
        async close() {},
      };

      const isolated = buildServer({
        prisma: db.prisma,
        config: TEST_CONFIG,
        embeddingProvider: gatedProvider,
        logSink: () => {
          throw new Error("logSink falhou no backfill");
        },
      });
      await isolated.ready();
      const mId = createLocalId();
      await db.prisma.meeting.create({
        data: {
          id: mId,
          workspaceId: s.workspaceId,
          ownerId: s.member.user.id,
          title: "Teste whenIdle mesmo turno",
          visibility: "workspace",
          status: "transcribed",
          startedAt: new Date("2026-12-07T10:00:00.000Z"),
        },
      });
      await db.prisma.transcriptSegment.create({
        data: {
          id: "seg-backfill-same-turn",
          meetingId: mId,
          startMs: 0,
          endMs: 1_000,
          text: "Segmento para validar whenIdle no mesmo turno e serialização.",
          source: "microphone",
          final: true,
        },
      });

      let idleResolved = false;
      const indexer = isolated.embeddingIndexer;
      expect(indexer).toBeDefined();
      if (!indexer) throw new Error("expected embeddingIndexer");

      // Inicia dois backfills e whenIdle() no MESMO turno síncrono (sem await intermediário).
      const b1 = indexer.backfill();
      const b2 = indexer.backfill();
      const idle = indexer.whenIdle().then(() => {
        idleResolved = true;
      });

      await firstEntered;
      await new Promise((r) => setTimeout(r, 20));
      // Enquanto b1 ainda está bloqueado no embed, whenIdle() NÃO pode ter resolvido nem b2 pode ter entrado.
      expect(idleResolved).toBe(false);
      expect(maxInFlight).toBe(1);

      releaseFirst();
      const [r1, r2] = await Promise.all([b1, b2, idle]);
      expect(idleResolved).toBe(true);
      expect(maxInFlight).toBe(1);
      expect(r1.indexed + r2.indexed).toBe(1);

      await isolated.close();
      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toEqual([]);

      // Confirma também que erro na inferência + logSink quebrado durante backfill() não geram unhandledRejection.
      const failingProvider: EmbeddingProvider = {
        modelVersion: provider.modelVersion,
        async embed() {
          throw new Error("falha simulada no backfill");
        },
        async close() {},
      };
      const isolatedFail = buildServer({
        prisma: db.prisma,
        config: TEST_CONFIG,
        embeddingProvider: failingProvider,
        logSink: () => {
          throw new Error("logSink falhou no erro do backfill");
        },
      });
      await isolatedFail.ready();
      await db.prisma.transcriptSegment.create({
        data: {
          id: "seg-backfill-fail-log",
          meetingId: mId,
          startMs: 1_000,
          endMs: 2_000,
          text: "Segmento para validar falha de inferência + logSink no backfill.",
          source: "microphone",
          final: true,
        },
      });
      const failIndexer = isolatedFail.embeddingIndexer;
      expect(failIndexer).toBeDefined();
      if (!failIndexer) throw new Error("expected embeddingIndexer");
      const failRes = await failIndexer.backfill();
      expect(failRes.failed).toBeGreaterThanOrEqual(1);
      await isolatedFail.close();
      await new Promise((r) => setTimeout(r, 20));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});

/**
 * Execução real com o MiniLM QUInt8 pinado: só roda com `PAUTA_EMBEDDING_MODEL_DIR`. Indexa o
 * corpus sintético pt-BR pela API e consulta pela rota, com a mesma autorização.
 */
const modelDir = process.env.PAUTA_EMBEDDING_MODEL_DIR?.trim();

describe.runIf(modelDir)(
  "@pauta/api — busca híbrida com o MiniLM QUInt8 real (corpus pt-BR)",
  () => {
    let db: DatabaseHandle;
    let app: FastifyInstance;
    let real: LocalOnnxEmbeddingProvider;
    const corpus = JSON.parse(
      readFileSync(
        resolve(
          dirname(fileURLToPath(import.meta.url)),
          "../../../../bench/006-embeddings/corpus.json",
        ),
        "utf8",
      ),
    ) as {
      segments: Record<string, string>;
      queries: Array<{ id: string; text: string; relevant: string[] }>;
    };

    beforeAll(async () => {
      db = createDatabaseClient(TEST_CONFIG.databaseUrl);
      real = await LocalOnnxEmbeddingProvider.load(modelDir ?? "");
      app = buildServer({
        prisma: db.prisma,
        config: TEST_CONFIG,
        logSink: () => {},
        embeddingProvider: real,
      });
      await app.ready();
      await db.prisma.$executeRawUnsafe(`
      TRUNCATE TABLE "audit_logs", "segment_embeddings", "transcript_segments", "meeting_shares",
        "deleted_meeting_tombstones", "meetings", "memberships", "workspaces", "auth_sessions", "users"
      CASCADE
    `);
    }, 120_000);

    afterAll(async () => {
      await app?.close();
      await real?.close();
      await db?.disconnect();
    });

    it("recupera paráfrases do corpus, não responde consulta sem relação e não vaza outro tenant", async () => {
      const register = async (email: string) => {
        const res = await app.inject({
          method: "POST",
          url: "/v1/auth/register",
          payload: { email, name: email, password: "SenhaForteBusca!2026" },
        });
        return res.json() as { accessToken: string };
      };
      const user = await register("corpus@example.com");
      const intruder = await register("intruso@example.com");
      const ws = async (token: string, slug: string) =>
        (
          await app.inject({
            method: "POST",
            url: "/v1/workspaces",
            headers: { authorization: `Bearer ${token}` },
            payload: { name: slug, slug },
          })
        ).json().workspace.id as string;
      const workspaceId = await ws(user.accessToken, "ws-corpus");
      const otherWs = await ws(intruder.accessToken, "ws-intruso");

      const put = async (token: string, wsId: string, segments: Array<[string, string]>) => {
        const id = createLocalId();
        await app.inject({
          method: "PUT",
          url: `/v1/meetings/${id}`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            workspaceId: wsId,
            title: "Corpus",
            visibility: "workspace",
            status: "transcribed",
            startedAt: "2026-12-07T10:00:00.000Z",
          },
        });
        const res = await app.inject({
          method: "PUT",
          url: `/v1/meetings/${id}/segments`,
          headers: { authorization: `Bearer ${token}` },
          payload: {
            segments: segments.map(([sid, text], i) => ({
              id: sid,
              startMs: i * 10_000,
              endMs: i * 10_000 + 5_000,
              text,
              source: "microphone",
              final: true,
            })),
          },
        });
        expect(res.statusCode).toBe(200);
      };
      const ids = Object.keys(corpus.segments).sort();
      await put(
        user.accessToken,
        workspaceId,
        ids.map((id) => [id, corpus.segments[id] ?? ""]),
      );
      // O outro tenant guarda cópias idênticas: similaridade 1,0 com as do ator.
      await put(
        intruder.accessToken,
        otherWs,
        ids.map((id) => [`x-${id}`, corpus.segments[id] ?? ""]),
      );
      await app.embeddingIndexer?.whenIdle();
      const counts = await db.prisma.$queryRaw<Array<{ n: number }>>`
      SELECT count(*)::int AS n FROM segment_embeddings WHERE model_version = ${EMBEDDING_MODEL_VERSION}
    `;
      expect(counts[0]?.n).toBe(ids.length * 2);

      const ask = async (query: string, limit = 5) =>
        (
          await app.inject({
            method: "POST",
            url: "/v1/search",
            headers: { authorization: `Bearer ${user.accessToken}` },
            payload: { workspaceId, query, limit },
          })
        ).json().items as Hit[];

      // Recall@5 da busca híbrida pela rota, só com o escopo do ator.
      const recall: number[] = [];
      for (const query of corpus.queries.filter((q) => q.relevant.length > 0)) {
        const hits = await ask(query.text);
        expect(hits.every((h) => !h.segmentId.startsWith("x-"))).toBe(true);
        const top = hits.map((h) => h.segmentId);
        recall.push(query.relevant.filter((r) => top.includes(r)).length / query.relevant.length);
      }
      const recallAt5 = recall.reduce((a, b) => a + b, 0) / recall.length;
      // Benchmark aprovado (só semântica): 84,8%. A fusão com a busca textual não pode piorar.
      expect(recallAt5).toBeGreaterThanOrEqual(0.8478260869565217);

      // Paráfrase sem termo em comum: "fica guardada uma semana" → cópia de segurança (s21).
      const paraphrase = await ask("Por quanto tempo o backup fica guardado?", 3);
      expect(paraphrase.map((h) => h.segmentId)).toContain("s21");

      // Consulta sem relação com o corpus: nenhuma evidência.
      expect(await ask("Qual a melhor receita de bolo de chocolate com morango?")).toEqual([]);
      expect(await ask("Me recomenda um filme de terror")).toEqual([]);
    }, 300_000);
  },
);
