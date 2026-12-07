import type { PrismaClient } from "@pauta/database";
import { EMBEDDING_MODEL, type SafeLogger } from "@pauta/shared";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { createEmbeddingIndexer } from "./embedding-indexer.ts";
import type { EmbeddingProvider } from "./embeddings.ts";

interface StubSegment {
  id: string;
  meeting_id: string;
  workspace_id: string;
  text: string;
}

function makeUnitVector(): Float32Array {
  const vec = new Float32Array(EMBEDDING_MODEL.dimension);
  vec[0] = 1;
  return vec;
}

function createStubPrisma(segments: StubSegment[]): PrismaClient {
  const indexed = new Set<string>();
  const stub = {
    async $queryRaw(_strings: TemplateStringsArray, ...values: unknown[]) {
      // Parâmetros de readBatch: [modelVersion, cursor, meetingId, meetingId, batchSize]
      const cursor = String(values[1] ?? "");
      const meetingId = values[2] == null ? null : String(values[2]);
      const limit = Number(values[4] ?? 32);
      return segments
        .filter(
          (s) =>
            !indexed.has(s.id) &&
            s.id > cursor &&
            (meetingId === null || s.meeting_id === meetingId),
        )
        .sort((a, b) => (a.id < b.id ? -1 : a.id > b.id ? 1 : 0))
        .slice(0, limit);
    },
    async $transaction<T>(fn: (tx: unknown) => Promise<T>): Promise<T> {
      const tx = {
        async $executeRaw(_strings: TemplateStringsArray, ...values: unknown[]) {
          // acquireMeetingAdvisoryLock usa 1 valor (meetingId); writeMeeting passa [modelVersion, ids, ...]
          const maybeIds = values[1];
          if (Array.isArray(maybeIds)) {
            for (const id of maybeIds) {
              indexed.add(String(id));
            }
            return maybeIds.length;
          }
          return 0;
        },
        async $queryRaw() {
          return [];
        },
      };
      return fn(tx);
    },
  };
  return stub as unknown as PrismaClient;
}

function createThrowingLogger(shouldThrow: boolean): SafeLogger {
  const emit = () => {
    if (shouldThrow) throw new Error("logSink indisponível");
  };
  return {
    info: emit,
    warn: emit,
    error: emit,
  };
}

describe("createEmbeddingIndexer — propriedades de ciclo de vida e concorrência (fast-check)", () => {
  it("propriedade: backfills simultâneos serializam, whenIdle() aguarda trabalho do mesmo turno, close() drena e nunca há unhandledRejection", async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            backfillCount: fc.integer({ min: 1, max: 4 }),
            segmentCount: fc.integer({ min: 1, max: 4 }),
            embedDelayMs: fc.integer({ min: 1, max: 8 }),
            failPattern: fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
            loggerThrows: fc.boolean(),
            includeScheduleBeforeBackfill: fc.boolean(),
            closeEarly: fc.boolean(),
          }),
          async (cfg) => {
            const segments: StubSegment[] = Array.from({ length: cfg.segmentCount }, (_, i) => ({
              id: `seg-${String(i).padStart(3, "0")}`,
              meeting_id: "m-prop",
              workspace_id: "00000000-0000-4000-8000-000000000001",
              text: `Texto ${i}`,
            }));

            let inFlight = 0;
            let maxInFlight = 0;
            let callIndex = 0;
            let closedAtMs: number | null = null;
            let embedStartedAfterClose = false;

            const provider: EmbeddingProvider = {
              modelVersion: EMBEDDING_MODEL.modelVersion,
              async embed(texts) {
                if (closedAtMs !== null) {
                  embedStartedAfterClose = true;
                }
                const idx = callIndex;
                callIndex += 1;
                inFlight += 1;
                maxInFlight = Math.max(maxInFlight, inFlight);
                try {
                  await new Promise((r) => setTimeout(r, cfg.embedDelayMs));
                  const shouldFail = cfg.failPattern[idx % cfg.failPattern.length] ?? false;
                  if (shouldFail) {
                    throw new Error("falha simulada na inferência");
                  }
                  return texts.map(() => makeUnitVector());
                } finally {
                  inFlight -= 1;
                }
              },
              async close() {},
            };

            const indexer = createEmbeddingIndexer({
              prisma: createStubPrisma(segments),
              provider,
              logger: createThrowingLogger(cfg.loggerThrows),
              batchSize: 2,
            });

            if (cfg.includeScheduleBeforeBackfill) {
              indexer.schedule("m-prop");
            }

            // Dispara N backfills e whenIdle() no mesmo turno síncrono (sem await entre eles).
            let settledBackfills = 0;
            const backfillPromises = Array.from({ length: cfg.backfillCount }, () =>
              indexer.backfill().then((res) => {
                settledBackfills += 1;
                return res;
              }),
            );

            let settledWhenIdleResolved = -1;
            const idlePromise = indexer.whenIdle().then(() => {
              settledWhenIdleResolved = settledBackfills;
            });

            if (cfg.closeEarly) {
              await indexer.close();
              closedAtMs = Date.now();
              // Após close(), nenhum embed pode estar em andamento e chamadas futuras são no-op.
              expect(inFlight).toBe(0);
              const afterClose = await indexer.backfill();
              expect(afterClose).toEqual({ indexed: 0, skipped: 0, failed: 0 });
              indexer.schedule("m-prop");
              await indexer.whenIdle();
              expect(embedStartedAfterClose).toBe(false);
            }

            await Promise.all([...backfillPromises, idlePromise]);

            // whenIdle() só pode resolver depois que todos os backfills do mesmo turno terminaram.
            expect(settledWhenIdleResolved).toBe(cfg.backfillCount);
            // Passadas nunca concorrem entre si na inferência.
            expect(maxInFlight).toBeLessThanOrEqual(1);
            expect(inFlight).toBe(0);

            if (!cfg.closeEarly) {
              await indexer.close();
              closedAtMs = Date.now();
              expect(inFlight).toBe(0);
              expect(embedStartedAfterClose).toBe(false);
            }
          },
        ),
        { numRuns: 35 },
      );

      await new Promise((r) => setTimeout(r, 10));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
