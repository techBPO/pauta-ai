import { randomBytes } from "node:crypto";
import {
  acquireMeetingAdvisoryLock,
  acquireWorkspaceRowLock,
  normalizeEmail,
  Prisma,
  type PrismaClient,
} from "@pauta/database";
import {
  authorizeWorkspaceMemberMutation,
  createApiError,
  WORKSPACE_ROLES,
  type WorkspaceRole,
} from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import { type createRequireAuth, isValidUuid } from "../plugins/auth.ts";

const slugSchema = z
  .string()
  .trim()
  .toLowerCase()
  .min(2)
  .max(64)
  .regex(/^[a-z0-9]+(?:-[a-z0-9]+)*$/);

const createWorkspaceSchema = z.object({
  name: z.string().trim().min(1).max(100),
  slug: slugSchema.optional(),
});

const addMemberSchema = z.object({
  email: z.string().trim().email().max(254),
  role: z.enum(WORKSPACE_ROLES),
});

const updateMemberRoleSchema = z.object({
  role: z.enum(WORKSPACE_ROLES),
});

function buildSlugFromName(name: string): string {
  const base = name
    .normalize("NFD")
    .replace(/[\u0300-\u036f]/g, "")
    .toLowerCase()
    .replace(/[^a-z0-9]+/g, "-")
    .replace(/^-+|-+$/g, "")
    .slice(0, 48);
  const suffix = randomBytes(3).toString("hex");
  return `${base || "workspace"}-${suffix}`;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

export function registerWorkspaceRoutes(
  app: FastifyInstance,
  deps: {
    prisma: PrismaClient;
    requireAuth: ReturnType<typeof createRequireAuth>;
  },
): void {
  const { prisma, requireAuth } = deps;

  app.post("/v1/workspaces", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const parsed = createWorkspaceSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Dados de workspace inválidos."));
    }

    const slug = parsed.data.slug ?? buildSlugFromName(parsed.data.name);

    try {
      const created = await prisma.$transaction(async (tx) => {
        const workspace = await tx.workspace.create({
          data: {
            name: parsed.data.name,
            slug,
            memberships: {
              create: {
                userId: auth.userId,
                role: "owner",
              },
            },
          },
          select: { id: true, name: true, slug: true, createdAt: true },
        });

        await tx.auditLog.create({
          data: {
            workspaceId: workspace.id,
            actorId: auth.userId,
            action: "workspace.created",
            resourceType: "workspace",
            resourceId: workspace.id,
          },
        });

        return workspace;
      });

      return reply.code(201).send({
        workspace: {
          id: created.id,
          name: created.name,
          slug: created.slug,
          role: "owner" as WorkspaceRole,
          createdAt: created.createdAt.toISOString(),
        },
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply
          .code(409)
          .send(createApiError("conflict", "Já existe um workspace com este slug."));
      }
      throw err;
    }
  });

  app.get("/v1/workspaces", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const memberships = await prisma.membership.findMany({
      where: { userId: auth.userId },
      orderBy: { createdAt: "asc" },
      select: {
        role: true,
        workspace: {
          select: { id: true, name: true, slug: true, createdAt: true },
        },
      },
    });

    return reply.code(200).send({
      items: memberships.map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        slug: m.workspace.slug,
        role: m.role,
        createdAt: m.workspace.createdAt.toISOString(),
      })),
    });
  });

  app.get("/v1/workspaces/:id/members", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: workspaceId } = req.params as { id: string };
    if (!isValidUuid(workspaceId)) {
      return reply.code(404).send(createApiError("not_found", "Workspace não encontrado."));
    }

    const actorMembership = await prisma.membership.findUnique({
      where: { workspaceId_userId: { workspaceId, userId: auth.userId } },
      select: { role: true },
    });
    if (!actorMembership) {
      return reply.code(404).send(createApiError("not_found", "Workspace não encontrado."));
    }

    const members = await prisma.membership.findMany({
      where: { workspaceId },
      orderBy: { createdAt: "asc" },
      select: {
        role: true,
        createdAt: true,
        user: {
          select: { id: true, email: true, name: true },
        },
      },
    });

    return reply.code(200).send({
      items: members.map((m) => ({
        userId: m.user.id,
        email: m.user.email,
        name: m.user.name,
        role: m.role,
        joinedAt: m.createdAt.toISOString(),
      })),
    });
  });

  app.post("/v1/workspaces/:id/members", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: workspaceId } = req.params as { id: string };
    if (!isValidUuid(workspaceId)) {
      return reply.code(404).send(createApiError("not_found", "Workspace não encontrado."));
    }

    const parsed = addMemberSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(createApiError("validation_error", "Dados de membro inválidos."));
    }

    const normalizedEmail = normalizeEmail(parsed.data.email);

    try {
      const outcome = await prisma.$transaction(async (tx) => {
        // Lock exclusivo no workspace garante que um ator removido/rebaixado concorrentemente
        // não consiga adicionar membros nem recriar a própria associação.
        const locked = await acquireWorkspaceRowLock(tx, workspaceId);
        if (!locked) {
          return { kind: "not_found" as const, message: "Workspace não encontrado." };
        }

        const actorMembership = await tx.membership.findUnique({
          where: { workspaceId_userId: { workspaceId, userId: auth.userId } },
          select: { role: true },
        });

        const decision = authorizeWorkspaceMemberMutation(
          { userId: auth.userId, workspaceId, role: actorMembership?.role ?? null },
          workspaceId,
          null,
          parsed.data.role,
        );
        if (!decision.allowed) {
          return {
            kind: decision.status === 404 ? ("not_found" as const) : ("forbidden" as const),
            message:
              decision.status === 404
                ? "Workspace não encontrado."
                : "Sem permissão para adicionar este papel ao workspace.",
          };
        }

        const targetUser = await tx.user.findUnique({
          where: { email: normalizedEmail },
          select: { id: true, email: true, name: true },
        });
        if (!targetUser) {
          return {
            kind: "not_found" as const,
            message: "Usuário não encontrado para o e-mail informado.",
          };
        }

        const membership = await tx.membership.create({
          data: {
            workspaceId,
            userId: targetUser.id,
            role: parsed.data.role,
          },
          select: { role: true, createdAt: true },
        });

        await tx.auditLog.create({
          data: {
            workspaceId,
            actorId: auth.userId,
            action: "workspace.member.added",
            resourceType: "membership",
            resourceId: targetUser.id,
          },
        });

        return {
          kind: "created" as const,
          member: {
            userId: targetUser.id,
            email: targetUser.email,
            name: targetUser.name,
            role: membership.role,
            joinedAt: membership.createdAt.toISOString(),
          },
        };
      });

      if (outcome.kind === "not_found") {
        return reply.code(404).send(createApiError("not_found", outcome.message));
      }
      if (outcome.kind === "forbidden") {
        return reply.code(403).send(createApiError("forbidden", outcome.message));
      }

      return reply.code(201).send({ member: outcome.member });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply
          .code(409)
          .send(createApiError("conflict", "Usuário já é membro deste workspace."));
      }
      throw err;
    }
  });

  app.patch("/v1/workspaces/:id/members/:userId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: workspaceId, userId: targetUserId } = req.params as {
      id: string;
      userId: string;
    };
    if (!isValidUuid(workspaceId) || !isValidUuid(targetUserId)) {
      return reply.code(404).send(createApiError("not_found", "Recurso não encontrado."));
    }

    const parsed = updateMemberRoleSchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(createApiError("validation_error", "Papel de membro inválido."));
    }

    const outcome = await prisma.$transaction(async (tx) => {
      // Lock exclusivo no workspace serializa alterações concorrentes de owners (INV-16).
      const locked = await acquireWorkspaceRowLock(tx, workspaceId);
      if (!locked) return { kind: "not_found" as const };

      const actorMembership = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: auth.userId } },
        select: { role: true },
      });
      if (!actorMembership) return { kind: "not_found" as const };

      // Verifica se o ator pode gerenciar membros antes de revelar existência do alvo.
      const basePerm = authorizeWorkspaceMemberMutation(
        { userId: auth.userId, workspaceId, role: actorMembership.role },
        workspaceId,
        "member",
        parsed.data.role,
      );
      if (!basePerm.allowed) return { kind: "forbidden" as const };

      const targetMembership = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: targetUserId } },
        select: {
          id: true,
          role: true,
          createdAt: true,
          user: { select: { id: true, email: true, name: true } },
        },
      });
      if (!targetMembership) return { kind: "not_found" as const };

      const fullPerm = authorizeWorkspaceMemberMutation(
        { userId: auth.userId, workspaceId, role: actorMembership.role },
        workspaceId,
        targetMembership.role,
        parsed.data.role,
      );
      if (!fullPerm.allowed) return { kind: "forbidden" as const };

      if (targetMembership.role === "owner" && parsed.data.role !== "owner") {
        const ownerCount = await tx.membership.count({
          where: { workspaceId, role: "owner" },
        });
        if (ownerCount <= 1) {
          return { kind: "last_owner" as const };
        }
      }

      const updated = await tx.membership.update({
        where: { id: targetMembership.id },
        data: { role: parsed.data.role },
        select: { role: true, createdAt: true },
      });

      await tx.auditLog.create({
        data: {
          workspaceId,
          actorId: auth.userId,
          action: "workspace.member.role_updated",
          resourceType: "membership",
          resourceId: targetUserId,
        },
      });

      return {
        kind: "ok" as const,
        member: {
          userId: targetMembership.user.id,
          email: targetMembership.user.email,
          name: targetMembership.user.name,
          role: updated.role,
          joinedAt: updated.createdAt.toISOString(),
        },
      };
    });

    if (outcome.kind === "not_found") {
      return reply.code(404).send(createApiError("not_found", "Recurso não encontrado."));
    }
    if (outcome.kind === "forbidden") {
      return reply
        .code(403)
        .send(createApiError("forbidden", "Sem permissão para alterar este membro."));
    }
    if (outcome.kind === "last_owner") {
      return reply
        .code(409)
        .send(
          createApiError(
            "last_owner_protected",
            "O workspace não pode ficar sem nenhum owner ativo.",
          ),
        );
    }

    return reply.code(200).send({ member: outcome.member });
  });

  app.delete("/v1/workspaces/:id/members/:userId", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const { id: workspaceId, userId: targetUserId } = req.params as {
      id: string;
      userId: string;
    };
    if (!isValidUuid(workspaceId) || !isValidUuid(targetUserId)) {
      return reply.code(404).send(createApiError("not_found", "Recurso não encontrado."));
    }

    const outcome = await prisma.$transaction(async (tx) => {
      // Lock exclusivo no workspace serializa remoções concorrentes de owners (INV-16).
      const locked = await acquireWorkspaceRowLock(tx, workspaceId);
      if (!locked) return { kind: "not_found" as const };

      const actorMembership = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: auth.userId } },
        select: { role: true },
      });
      if (!actorMembership) return { kind: "not_found" as const };

      const basePerm = authorizeWorkspaceMemberMutation(
        { userId: auth.userId, workspaceId, role: actorMembership.role },
        workspaceId,
        "member",
        null,
      );
      if (!basePerm.allowed) return { kind: "forbidden" as const };

      const targetMembership = await tx.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: targetUserId } },
        select: { id: true, role: true },
      });
      if (!targetMembership) return { kind: "not_found" as const };

      const fullPerm = authorizeWorkspaceMemberMutation(
        { userId: auth.userId, workspaceId, role: actorMembership.role },
        workspaceId,
        targetMembership.role,
        null,
      );
      if (!fullPerm.allowed) return { kind: "forbidden" as const };

      if (targetMembership.role === "owner") {
        const ownerCount = await tx.membership.count({
          where: { workspaceId, role: "owner" },
        });
        if (ownerCount <= 1) {
          return { kind: "last_owner" as const };
        }
      }

      // 1. Remove membership do usuário no workspace.
      await tx.membership.delete({ where: { id: targetMembership.id } });

      // 2. Adquire advisory locks em ordem determinística (id ASC) para todas as reuniões
      // impactadas (do membro removido ou compartilhadas com ele) ANTES de mutar
      // meeting_shares/meetings, mantendo hierarquia estrita de locks sem deadlock.
      const impactedMeetings = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT DISTINCT m."id"
        FROM "meetings" m
        LEFT JOIN "meeting_shares" ms
          ON ms."meeting_id" = m."id" AND ms."user_id" = ${targetUserId}::uuid
        WHERE m."workspace_id" = ${workspaceId}::uuid
          AND (m."owner_id" = ${targetUserId}::uuid OR ms."id" IS NOT NULL)
        ORDER BY m."id" ASC
      `;
      const lockedMeetingIds = new Set<string>();
      for (const row of impactedMeetings) {
        await acquireMeetingAdvisoryLock(tx, row.id);
        lockedMeetingIds.add(row.id);
      }

      // 3. Revoga imediatamente todos os MeetingShare do usuário neste workspace (INV-07).
      await tx.meetingShare.deleteMany({
        where: {
          userId: targetUserId,
          meeting: { workspaceId },
        },
      });

      // 4. Purga em cascata (com tombstone sob advisory lock) qualquer reunião do workspace
      // que ficou sem nenhum leitor autorizado: private sem dono ativo, ou shared órfã sem
      // destinatários restantes (inclusive quando sai o último destinatário).
      const zeroReaderMeetings = await tx.$queryRaw<Array<{ id: string }>>`
        SELECT m."id"
        FROM "meetings" m
        WHERE m."workspace_id" = ${workspaceId}::uuid
          AND NOT EXISTS (
            SELECT 1 FROM "memberships" owner_mem
            WHERE owner_mem."workspace_id" = m."workspace_id"
              AND owner_mem."user_id" = m."owner_id"
          )
          AND (
            m."visibility" = 'private'
            OR (
              m."visibility" = 'shared'
              AND NOT EXISTS (
                SELECT 1 FROM "meeting_shares" ms
                WHERE ms."meeting_id" = m."id"
              )
            )
          )
        ORDER BY m."id" ASC
      `;

      for (const row of zeroReaderMeetings) {
        if (!lockedMeetingIds.has(row.id)) {
          await acquireMeetingAdvisoryLock(tx, row.id);
          lockedMeetingIds.add(row.id);
        }
        const deleted = await tx.meeting.deleteMany({ where: { id: row.id } });
        if (deleted.count > 0) {
          await tx.deletedMeetingTombstone.upsert({
            where: { meetingId: row.id },
            update: {},
            create: { meetingId: row.id },
          });
        }
      }

      await tx.auditLog.create({
        data: {
          workspaceId,
          actorId: auth.userId,
          action: "workspace.member.removed",
          resourceType: "membership",
          resourceId: targetUserId,
        },
      });

      return { kind: "ok" as const };
    });

    if (outcome.kind === "not_found") {
      return reply.code(404).send(createApiError("not_found", "Recurso não encontrado."));
    }
    if (outcome.kind === "forbidden") {
      return reply
        .code(403)
        .send(createApiError("forbidden", "Sem permissão para remover este membro."));
    }
    if (outcome.kind === "last_owner") {
      return reply
        .code(409)
        .send(
          createApiError(
            "last_owner_protected",
            "O workspace não pode ficar sem nenhum owner ativo.",
          ),
        );
    }

    return reply.code(204).send();
  });
}
