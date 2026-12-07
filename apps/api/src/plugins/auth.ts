import type { PrismaClient } from "@pauta/database";
import { createApiError } from "@pauta/shared";
import type { FastifyReply, FastifyRequest } from "fastify";
import { verifyAccessToken } from "../lib/tokens.ts";

export interface AuthenticatedContext {
  userId: string;
  sessionId: string;
}

const UUID_REGEX = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export function isValidUuid(value: string): boolean {
  return UUID_REGEX.test(value);
}

export function createRequireAuth(prisma: PrismaClient, authSecret: string) {
  return async function requireAuth(
    req: FastifyRequest,
    reply: FastifyReply,
  ): Promise<AuthenticatedContext | null> {
    const header = req.headers.authorization;
    if (typeof header !== "string" || !header.startsWith("Bearer ")) {
      await reply.code(401).send(createApiError("unauthorized", "Autenticação obrigatória."));
      return null;
    }

    const token = header.slice("Bearer ".length).trim();
    const claims = verifyAccessToken(token, authSecret);
    if (!claims || !isValidUuid(claims.sub) || !isValidUuid(claims.sid)) {
      await reply.code(401).send(createApiError("unauthorized", "Token inválido ou expirado."));
      return null;
    }

    const session = await prisma.authSession.findUnique({
      where: { id: claims.sid },
      select: {
        id: true,
        userId: true,
        revokedAt: true,
        rotatedAt: true,
        expiresAt: true,
        lastUsedAt: true,
      },
    });

    const now = new Date();
    if (
      !session ||
      session.userId !== claims.sub ||
      session.revokedAt !== null ||
      session.rotatedAt !== null ||
      session.expiresAt <= now
    ) {
      await reply.code(401).send(createApiError("unauthorized", "Sessão revogada ou expirada."));
      return null;
    }

    // Marca o primeiro uso da sessão para distinguir reuso malicioso de resposta perdida no refresh.
    if (session.lastUsedAt === null) {
      await prisma.authSession.updateMany({
        where: { id: session.id, lastUsedAt: null },
        data: { lastUsedAt: now },
      });
    }

    return { userId: claims.sub, sessionId: claims.sid };
  };
}
