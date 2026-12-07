import { randomUUID } from "node:crypto";
import { normalizeEmail, Prisma, type PrismaClient } from "@pauta/database";
import { createApiError } from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { z } from "zod";
import type { ApiConfig } from "../config.ts";
import { hashPassword, verifyDummyPassword, verifyPassword } from "../lib/password.ts";
import { generateRefreshToken, hashRefreshToken, signAccessToken } from "../lib/tokens.ts";
import type { createRequireAuth } from "../plugins/auth.ts";

const registerBodySchema = z.object({
  email: z.string().trim().email().max(254),
  name: z.string().trim().min(1).max(120),
  password: z.string().min(10).max(128),
});

const loginBodySchema = z.object({
  email: z.string().trim().email().max(254),
  password: z.string().min(1).max(128),
});

const refreshBodySchema = z.object({
  refreshToken: z.string().trim().min(16).max(512),
});

interface LockedSessionRow {
  id: string;
  user_id: string;
  family_id: string;
  rotated_at: Date | null;
  replaced_by_session_id: string | null;
  expires_at: Date;
  revoked_at: Date | null;
  last_used_at: Date | null;
}

function isUniqueConstraintError(err: unknown): boolean {
  return err instanceof Prisma.PrismaClientKnownRequestError && err.code === "P2002";
}

export function registerAuthRoutes(
  app: FastifyInstance,
  deps: {
    prisma: PrismaClient;
    config: ApiConfig;
    requireAuth: ReturnType<typeof createRequireAuth>;
  },
): void {
  const { prisma, config, requireAuth } = deps;

  app.post("/v1/auth/register", async (req, reply) => {
    const parsed = registerBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Dados de cadastro inválidos."));
    }

    const email = normalizeEmail(parsed.data.email);
    const passwordHash = await hashPassword(parsed.data.password);
    const refreshToken = generateRefreshToken();
    const refreshTokenHash = hashRefreshToken(refreshToken);
    const familyId = randomUUID();
    const now = new Date();
    const refreshExpiresAt = new Date(now.getTime() + config.refreshTokenTtlSec * 1000);

    try {
      const { user, session } = await prisma.$transaction(async (tx) => {
        const createdUser = await tx.user.create({
          data: {
            email,
            name: parsed.data.name,
            passwordHash,
          },
          select: { id: true, email: true, name: true, createdAt: true },
        });

        const createdSession = await tx.authSession.create({
          data: {
            userId: createdUser.id,
            refreshTokenHash,
            familyId,
            expiresAt: refreshExpiresAt,
          },
          select: { id: true },
        });

        return { user: createdUser, session: createdSession };
      });

      const { token: accessToken, expiresAt } = signAccessToken(
        {
          userId: user.id,
          sessionId: session.id,
          ttlSec: config.accessTokenTtlSec,
        },
        config.authSecret,
      );

      return reply.code(201).send({
        user: {
          id: user.id,
          email: user.email,
          name: user.name,
          createdAt: user.createdAt.toISOString(),
        },
        accessToken,
        refreshToken,
        expiresAt,
      });
    } catch (err) {
      if (isUniqueConstraintError(err)) {
        return reply.code(409).send(createApiError("conflict", "Este e-mail já está cadastrado."));
      }
      throw err;
    }
  });

  app.post("/v1/auth/login", async (req, reply) => {
    const parsed = loginBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply.code(400).send(createApiError("validation_error", "Dados de login inválidos."));
    }

    const email = normalizeEmail(parsed.data.email);
    const user = await prisma.user.findUnique({
      where: { email },
      select: { id: true, email: true, name: true, passwordHash: true, createdAt: true },
    });

    if (!user) {
      await verifyDummyPassword(parsed.data.password);
      return reply.code(401).send(createApiError("unauthorized", "Credenciais inválidas."));
    }

    const valid = await verifyPassword(parsed.data.password, user.passwordHash);
    if (!valid) {
      return reply.code(401).send(createApiError("unauthorized", "Credenciais inválidas."));
    }

    const refreshToken = generateRefreshToken();
    const refreshTokenHash = hashRefreshToken(refreshToken);
    const familyId = randomUUID();
    const now = new Date();
    const refreshExpiresAt = new Date(now.getTime() + config.refreshTokenTtlSec * 1000);

    const session = await prisma.authSession.create({
      data: {
        userId: user.id,
        refreshTokenHash,
        familyId,
        expiresAt: refreshExpiresAt,
      },
      select: { id: true },
    });

    const { token: accessToken, expiresAt } = signAccessToken(
      {
        userId: user.id,
        sessionId: session.id,
        ttlSec: config.accessTokenTtlSec,
      },
      config.authSecret,
    );

    return reply.code(200).send({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString(),
      },
      accessToken,
      refreshToken,
      expiresAt,
    });
  });

  app.post("/v1/auth/refresh", async (req, reply) => {
    const parsed = refreshBodySchema.safeParse(req.body);
    if (!parsed.success) {
      return reply
        .code(400)
        .send(createApiError("validation_error", "Refresh token ausente ou malformado."));
    }

    const providedHash = hashRefreshToken(parsed.data.refreshToken);

    const outcome = await prisma.$transaction(async (tx) => {
      const rows = await tx.$queryRaw<LockedSessionRow[]>`
        SELECT
          "id",
          "user_id",
          "family_id",
          "rotated_at",
          "replaced_by_session_id",
          "expires_at",
          "revoked_at",
          "last_used_at"
        FROM "auth_sessions"
        WHERE "refresh_token_hash" = ${providedHash}
        FOR UPDATE
      `;
      // Captura o relógio APÓS adquirir o lock FOR UPDATE para avaliar a janela de 15s corretamente.
      const now = new Date();
      const current = rows[0];
      if (!current) {
        return { kind: "unauthorized" as const };
      }

      if (current.revoked_at !== null) {
        await tx.authSession.updateMany({
          where: { familyId: current.family_id, revokedAt: null },
          data: { revokedAt: now },
        });
        return { kind: "reused" as const };
      }

      if (current.rotated_at !== null) {
        let successorUsed = false;
        if (current.replaced_by_session_id) {
          const successorRows = await tx.$queryRaw<
            Array<{ last_used_at: Date | null; rotated_at: Date | null }>
          >`
            SELECT "last_used_at", "rotated_at"
            FROM "auth_sessions"
            WHERE "id" = ${current.replaced_by_session_id}::uuid
            FOR UPDATE
          `;
          const successor = successorRows[0];
          successorUsed = Boolean(successor && (successor.last_used_at || successor.rotated_at));
        }

        const elapsedMs = now.getTime() - current.rotated_at.getTime();
        if (successorUsed || elapsedMs > config.refreshGraceWindowSec * 1000) {
          await tx.authSession.updateMany({
            where: { familyId: current.family_id, revokedAt: null },
            data: { revokedAt: now },
          });
          return { kind: "reused" as const };
        }

        return { kind: "already_rotated" as const };
      }

      if (current.expires_at <= now) {
        return { kind: "unauthorized" as const };
      }

      const nextRefreshToken = generateRefreshToken();
      const nextRefreshHash = hashRefreshToken(nextRefreshToken);
      const nextExpiresAt = new Date(now.getTime() + config.refreshTokenTtlSec * 1000);

      const successor = await tx.authSession.create({
        data: {
          userId: current.user_id,
          refreshTokenHash: nextRefreshHash,
          familyId: current.family_id,
          expiresAt: nextExpiresAt,
        },
        select: { id: true },
      });

      await tx.authSession.update({
        where: { id: current.id },
        data: {
          rotatedAt: now,
          lastUsedAt: now,
          replacedBySessionId: successor.id,
        },
      });

      return {
        kind: "rotated" as const,
        userId: current.user_id,
        sessionId: successor.id,
        refreshToken: nextRefreshToken,
      };
    });

    if (outcome.kind === "unauthorized") {
      return reply.code(401).send(createApiError("unauthorized", "Sessão inválida ou expirada."));
    }
    if (outcome.kind === "reused") {
      return reply
        .code(401)
        .send(
          createApiError(
            "refresh_token_reused",
            "Reutilização de refresh token detectada; família de sessões revogada.",
          ),
        );
    }
    if (outcome.kind === "already_rotated") {
      return reply
        .code(401)
        .send(
          createApiError(
            "refresh_already_rotated",
            "Refresh token já rotacionado recentemente; entre novamente se a resposta foi perdida.",
          ),
        );
    }

    const { token: accessToken, expiresAt } = signAccessToken(
      {
        userId: outcome.userId,
        sessionId: outcome.sessionId,
        ttlSec: config.accessTokenTtlSec,
      },
      config.authSecret,
    );

    return reply.code(200).send({
      accessToken,
      refreshToken: outcome.refreshToken,
      expiresAt,
    });
  });

  app.post("/v1/auth/logout", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    await prisma.authSession.updateMany({
      where: { id: auth.sessionId, userId: auth.userId, revokedAt: null },
      data: { revokedAt: new Date() },
    });

    return reply.code(204).send();
  });

  app.get("/v1/auth/me", async (req, reply) => {
    const auth = await requireAuth(req, reply);
    if (!auth) return;

    const user = await prisma.user.findUnique({
      where: { id: auth.userId },
      select: {
        id: true,
        email: true,
        name: true,
        createdAt: true,
        memberships: {
          orderBy: { createdAt: "asc" },
          select: {
            role: true,
            workspace: {
              select: { id: true, name: true, slug: true, createdAt: true },
            },
          },
        },
      },
    });

    if (!user) {
      return reply.code(401).send(createApiError("unauthorized", "Usuário não encontrado."));
    }

    return reply.code(200).send({
      user: {
        id: user.id,
        email: user.email,
        name: user.name,
        createdAt: user.createdAt.toISOString(),
      },
      workspaces: user.memberships.map((m) => ({
        id: m.workspace.id,
        name: m.workspace.name,
        slug: m.workspace.slug,
        role: m.role,
        createdAt: m.workspace.createdAt.toISOString(),
      })),
    });
  });
}
