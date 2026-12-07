import type { PrismaClient } from "@pauta/database";
import { createApiError } from "@pauta/shared";
import Fastify, { type FastifyInstance } from "fastify";
import type { ApiConfig } from "./config.ts";
import { createRequireAuth } from "./plugins/auth.ts";
import { registerSafeRequestLogging } from "./plugins/logger.ts";
import { registerAuthRoutes } from "./routes/auth.ts";
import { registerHealthRoutes } from "./routes/health.ts";
import { registerMeetingRoutes } from "./routes/meetings.ts";
import { registerSearchRoutes } from "./routes/search.ts";
import { registerWorkspaceRoutes } from "./routes/workspaces.ts";

export interface BuildServerOptions {
  prisma: PrismaClient;
  config: ApiConfig;
  logSink?: (line: string) => void;
}

export function buildServer(options: BuildServerOptions): FastifyInstance {
  const { prisma, config, logSink } = options;

  const app = Fastify({
    logger: false,
    bodyLimit: 1_048_576,
    trustProxy: false,
  });

  const safeLogger = registerSafeRequestLogging(app, logSink);

  app.addHook("onSend", async (_req, reply, payload) => {
    reply.header("X-Content-Type-Options", "nosniff");
    reply.header("X-Frame-Options", "DENY");
    reply.header("Cache-Control", "no-store");
    return payload;
  });

  app.setNotFoundHandler(async (_req, reply) => {
    return reply.code(404).send(createApiError("not_found", "Rota não encontrada."));
  });

  app.setErrorHandler(async (err, req, reply) => {
    const statusCode =
      typeof (err as { statusCode?: unknown }).statusCode === "number"
        ? (err as { statusCode: number }).statusCode
        : 500;
    const errorCode =
      typeof (err as { code?: unknown }).code === "string"
        ? (err as { code: string }).code
        : "internal_error";

    // INV-12: loga apenas código/classe do erro e rota, nunca payload nem stack com segredos.
    safeLogger.error("api.request.error", {
      method: req.method,
      route: req.routeOptions?.url ?? "unmatched",
      statusCode,
      errorCode,
    });

    if (statusCode === 413) {
      return reply
        .code(413)
        .send(createApiError("validation_error", "Payload excede o limite permitido."));
    }
    if (statusCode === 400) {
      return reply.code(400).send(createApiError("validation_error", "Requisição malformada."));
    }

    return reply
      .code(statusCode >= 400 && statusCode < 600 ? statusCode : 500)
      .send(createApiError("internal_error", "Erro interno ao processar a requisição."));
  });

  const requireAuth = createRequireAuth(prisma, config.authSecret);

  registerHealthRoutes(app);
  registerAuthRoutes(app, { prisma, config, requireAuth });
  registerWorkspaceRoutes(app, { prisma, requireAuth });
  registerMeetingRoutes(app, { prisma, requireAuth });
  registerSearchRoutes(app, { prisma, requireAuth });

  return app;
}
