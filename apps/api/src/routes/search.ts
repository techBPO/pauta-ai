import { Prisma, type PrismaClient } from "@pauta/database";
import {
  applySnippetBudget,
  createApiError,
  normalizeMeetingSelection,
  SEARCH_LIMIT_DEFAULT,
  SEARCH_LIMIT_MAX,
  SEARCH_MEETING_SELECTION_MAX,
  SEARCH_QUERY_MAX_CHARS,
  SEARCH_REVALIDATE_MAX_SOURCES,
  SEARCH_SNIPPET_MAX_BYTES,
  SEARCH_TOTAL_MAX_BYTES,
  type SearchHit,
} from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { createRequireAuth } from "../plugins/auth.ts";

// Mesmo formato aceito pelas rotas de reunião e segmento (Spec 005).
const MEETING_ID_REGEX = /^[A-Za-z0-9._-]{1,128}$/;
const meetingIdSchema = z.string().regex(MEETING_ID_REGEX);
const segmentIdSchema = z.string().min(1).max(128);

const searchBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    // Omitido: busca global no workspace. Presente: seleção explícita deduplicada.
    meetingIds: z
      .array(meetingIdSchema)
      .min(1)
      .max(SEARCH_MEETING_SELECTION_MAX)
      .transform((ids) => normalizeMeetingSelection(ids))
      .optional(),
    query: z.string().trim().min(1).max(SEARCH_QUERY_MAX_CHARS),
    limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).default(SEARCH_LIMIT_DEFAULT),
  })
  .strict();

const revalidateBodySchema = z
  .object({
    workspaceId: z.string().uuid(),
    sources: z
      .array(z.object({ meetingId: meetingIdSchema, segmentId: segmentIdSchema }).strict())
      .min(1)
      .max(SEARCH_REVALIDATE_MAX_SOURCES)
      .refine(
        (sources) =>
          new Set(sources.map((s) => JSON.stringify([s.meetingId, s.segmentId]))).size ===
          sources.length,
      ),
  })
  .strict();

const NOT_FOUND_MESSAGE = "Reunião não encontrada.";

/**
 * Reuniões que o ator lê hoje, dentro do workspace solicitado e, se houver, da seleção
 * explícita. Mesmo predicado de `GET /v1/meetings` (INV-07): membership atual, tenant e
 * visibilidade própria/workspace/compartilhamento explícito, sem bypass de `owner` ou `admin`.
 */
function authorizedMeetingsSql(
  userId: string,
  workspaceId: string,
  meetingIds: string[] | undefined,
) {
  const selection =
    meetingIds === undefined ? Prisma.empty : Prisma.sql`AND m.id = ANY(${meetingIds}::text[])`;
  return Prisma.sql`
    SELECT m.id, m.title, m.started_at
    FROM meetings m
    JOIN memberships am
      ON am.workspace_id = m.workspace_id AND am.user_id = ${userId}::uuid
    WHERE m.workspace_id = ${workspaceId}::uuid
      ${selection}
      AND (
        m.owner_id = ${userId}::uuid
        OR m.visibility = 'workspace'
        OR (
          m.visibility = 'shared'
          AND EXISTS (
            SELECT 1 FROM meeting_shares sh
            WHERE sh.meeting_id = m.id AND sh.user_id = ${userId}::uuid
          )
        )
      )`;
}

interface SearchRow {
  is_member: boolean;
  authorized_meetings: number;
  meeting_id: string | null;
  meeting_title: string | null;
  meeting_started_at: Date | null;
  segment_id: string | null;
  start_ms: number | null;
  end_ms: number | null;
  text: string | null;
}

export function registerSearchRoutes(
  app: FastifyInstance,
  deps: {
    prisma: PrismaClient;
    requireAuth: ReturnType<typeof createRequireAuth>;
  },
): void {
  const { prisma, requireAuth } = deps;

  // POST /v1/search — a pergunta fica no corpo; nunca na URL nem nos logs.
  app.post("/v1/search", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const parsed = searchBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(createApiError("validation_error", "Busca inválida."));
    }
    const { workspaceId, meetingIds, query, limit } = parsed.data;

    // Uma única consulta: autorização materializada antes da correspondência textual, do
    // ranking e do limite. Pontuação só depende do próprio segmento (sem estatística do corpus),
    // então segmentos inacessíveis nunca alteram os hits do ator.
    const rows = await prisma.$queryRaw<SearchRow[]>`
      WITH authorized_meetings AS MATERIALIZED (
        ${authorizedMeetingsSql(auth.userId, workspaceId, meetingIds)}
      ),
      authorized_segments AS MATERIALIZED (
        SELECT s.id, s.meeting_id, s.start_ms, s.end_ms, s.text,
               am.title, am.started_at,
               to_tsvector('portuguese', s.text) AS doc
        FROM transcript_segments s
        JOIN authorized_meetings am ON am.id = s.meeting_id
        WHERE s.final = true
      ),
      q AS (
        SELECT plainto_tsquery('portuguese', ${query}) AS full_query,
               tsvector_to_array(to_tsvector('portuguese', ${query})) AS lexemes
      ),
      scored AS (
        SELECT a.*,
               cardinality(ARRAY(
                 SELECT unnest(tsvector_to_array(a.doc))
                 INTERSECT
                 SELECT unnest(q.lexemes)
               )) AS matched,
               (a.doc @@ q.full_query) AS full_match,
               ts_rank_cd(a.doc, q.full_query) AS full_rank
        FROM authorized_segments a CROSS JOIN q
      ),
      hits AS (
        SELECT * FROM scored
        WHERE matched > 0
        ORDER BY matched DESC, full_match DESC, full_rank DESC, start_ms ASC, id ASC
        LIMIT ${limit}
      )
      SELECT EXISTS (
               SELECT 1 FROM memberships mb
               WHERE mb.workspace_id = ${workspaceId}::uuid AND mb.user_id = ${auth.userId}::uuid
             ) AS is_member,
             (SELECT count(*)::int FROM authorized_meetings) AS authorized_meetings,
             h.meeting_id, h.title AS meeting_title, h.started_at AS meeting_started_at,
             h.id AS segment_id, h.start_ms, h.end_ms, h.text
      FROM (SELECT 1) AS one
      LEFT JOIN LATERAL (
        SELECT * FROM hits
        ORDER BY matched DESC, full_match DESC, full_rank DESC, start_ms ASC, id ASC
      ) h ON true`;

    // Inexistente e inacessível recebem a mesma resposta (precedência 404, INV-07): sem
    // membership atual no workspace, ou seleção explícita com qualquer reunião fora do
    // alcance do ator. Nenhum resultado parcial é devolvido.
    const isMember = rows[0]?.is_member === true;
    const authorizedCount = rows[0]?.authorized_meetings ?? 0;
    if (!isMember || (meetingIds !== undefined && authorizedCount !== meetingIds.length)) {
      return reply.code(404).send(createApiError("not_found", NOT_FOUND_MESSAGE));
    }

    const ranked: Array<Omit<SearchHit, "truncated">> = [];
    for (const row of rows) {
      if (
        row.segment_id === null ||
        row.meeting_id === null ||
        row.meeting_started_at === null ||
        row.text === null
      ) {
        continue;
      }
      ranked.push({
        meetingId: row.meeting_id,
        meetingTitle: row.meeting_title ?? "",
        meetingStartedAt: row.meeting_started_at.toISOString(),
        segmentId: row.segment_id,
        startMs: row.start_ms ?? 0,
        endMs: row.end_ms ?? 0,
        text: row.text,
      });
    }

    const items: SearchHit[] = applySnippetBudget(ranked, {
      perItemBytes: SEARCH_SNIPPET_MAX_BYTES,
      totalBytes: SEARCH_TOTAL_MAX_BYTES,
    });
    return reply.code(200).send({ items });
  });

  // POST /v1/search/revalidate — confirma que todas as fontes de um turno seguem legíveis.
  app.post("/v1/search/revalidate", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const parsed = revalidateBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Fontes para revalidação inválidas."));
    }
    const { workspaceId, sources } = parsed.data;
    const meetingIds = sources.map((s) => s.meetingId);
    const segmentIds = sources.map((s) => s.segmentId);

    const rows = await prisma.$queryRaw<Array<{ confirmed: number }>>`
      WITH authorized_meetings AS MATERIALIZED (
        ${authorizedMeetingsSql(auth.userId, workspaceId, [...new Set(meetingIds)])}
      )
      SELECT count(*)::int AS confirmed
      FROM unnest(${meetingIds}::text[], ${segmentIds}::text[]) AS src(meeting_id, segment_id)
      JOIN authorized_meetings am ON am.id = src.meeting_id
      JOIN transcript_segments s
        ON s.id = src.segment_id AND s.meeting_id = src.meeting_id AND s.final = true`;

    if ((rows[0]?.confirmed ?? 0) !== sources.length) {
      return reply.code(404).send(createApiError("not_found", NOT_FOUND_MESSAGE));
    }
    return reply.code(204).send();
  });
}
