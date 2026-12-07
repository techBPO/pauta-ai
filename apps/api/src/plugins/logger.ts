import { createSafeLogger, type SafeLogger } from "@pauta/shared";
import type { FastifyInstance } from "fastify";

export function registerSafeRequestLogging(
  app: FastifyInstance,
  sink?: (line: string) => void,
): SafeLogger {
  const logger = createSafeLogger(sink);

  app.addHook("onRequest", async (req) => {
    (req as { _pautaStartMs?: number })._pautaStartMs = Date.now();
  });

  // INV-12: nunca loga bodies, headers Authorization/Cookie, query strings,
  // transcrições, notas, resumos, senhas ou tokens.
  app.addHook("onResponse", async (req, reply) => {
    const startMs = (req as { _pautaStartMs?: number })._pautaStartMs ?? Date.now();
    const route = req.routeOptions?.url ?? "unmatched";
    logger.info("api.request.completed", {
      method: req.method,
      route,
      statusCode: reply.statusCode,
      durationMs: Math.max(0, Date.now() - startMs),
    });
  });

  return logger;
}
