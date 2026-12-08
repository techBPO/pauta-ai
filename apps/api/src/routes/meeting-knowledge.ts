import { latestSummaryOrder, type PrismaClient } from "@pauta/database";
import { createApiError } from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { knowledgePath, knowledgeQuery } from "../lib/meeting-knowledge.ts";
import { meetingReadScope } from "../lib/meeting-read-scope.ts";
import type { createRequireAuth } from "../plugins/auth.ts";

function pageOf<T extends { id: string }>(rows: T[], limit: number) {
  const items = rows.slice(0, limit);
  return {
    items,
    nextCursor: rows.length > limit ? (items.at(-1)?.id ?? null) : null,
  };
}

export function registerMeetingKnowledgeRoute(
  app: FastifyInstance,
  {
    prisma,
    requireAuth,
  }: { prisma: PrismaClient; requireAuth: ReturnType<typeof createRequireAuth> },
): void {
  app.get(knowledgePath, async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const parsed = knowledgeQuery.safeParse(req.query);
    if (!parsed.success) {
      return reply.code(400).send(createApiError("validation_error", "Consulta inválida."));
    }
    const { workspaceId, meetingId, view, limit, cursor } = parsed.data;
    const confirmedPage = {
      where: { status: "confirmed", id: cursor === undefined ? undefined : { gt: cursor } },
      orderBy: { id: "asc" } as const,
      take: limit + 1,
    };

    // Prisma pode carregar relações em consultas separadas. A projeção lê a mesma
    // versão da ACL, da reunião e dos itens em todas elas.
    const [record] = await prisma.$transaction(
      [
        prisma.meeting.findFirst({
          where: { ...meetingReadScope(auth.userId, workspaceId), id: meetingId },
          select: {
            id: true,
            title: true,
            type: true,
            status: true,
            visibility: true,
            startedAt: true,
            endedAt: true,
            durationMs: true,
            summaryVersions: {
              orderBy: latestSummaryOrder,
              take: 1,
              select: {
                id: true,
                revision: true,
                summary: view === "meeting",
                decisions: view === "decisions" && {
                  ...confirmedPage,
                  select: { id: true, text: true, segmentIdsJson: true },
                },
                actionItems: view === "action_items" && {
                  ...confirmedPage,
                  select: {
                    id: true,
                    title: true,
                    assignee: true,
                    dueDate: true,
                    segmentIdsJson: true,
                  },
                },
              },
            },
          },
        }),
      ],
      { isolationLevel: "RepeatableRead" },
    );
    if (!record) {
      return reply.code(404).send(createApiError("not_found", "Reunião não encontrada."));
    }

    const { summaryVersions, startedAt, endedAt, ...meeting } = record;
    const latest = summaryVersions[0];
    const summary = latest ? { id: latest.id, revision: latest.revision } : null;
    if (view === "meeting") {
      return reply.send({
        meeting: {
          ...meeting,
          startedAt: startedAt.toISOString(),
          endedAt: endedAt?.toISOString() ?? null,
        },
        summary: latest ? { id: latest.id, revision: latest.revision, text: latest.summary } : null,
      });
    }

    const rows = (view === "decisions" ? latest?.decisions : latest?.actionItems) ?? [];
    const page = pageOf(
      rows.map(({ segmentIdsJson, ...item }) => ({ ...item, segmentIds: segmentIdsJson })),
      limit,
    );
    return reply.send({ meetingId: meeting.id, summary, ...page });
  });
}
