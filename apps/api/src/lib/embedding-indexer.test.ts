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

type IndexerOp =
  | { kind: "backfill" }
  | { kind: "schedule"; meetingId: string | undefined }
  | { kind: "whenIdle" }
  | { kind: "close" };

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

const opArb: fc.Arbitrary<IndexerOp> = fc.oneof(
  fc.constant<IndexerOp>({ kind: "backfill" }),
  fc.constantFrom<string | undefined>("m-1", "m-2", undefined).map((meetingId) => ({
    kind: "schedule" as const,
    meetingId,
  })),
  fc.constant<IndexerOp>({ kind: "whenIdle" }),
  fc.constant<IndexerOp>({ kind: "close" }),
);

describe("createEmbeddingIndexer — propriedades de ciclo de vida e concorrência (fast-check)", () => {
  it("propriedade: sequências arbitrárias no mesmo turno serializam passadas, respeitam barreira de whenIdle()/close() e não geram unhandledRejection", async () => {
    const rejections: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      rejections.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.record({
            ops: fc.array(opArb, { minLength: 2, maxLength: 12 }),
            segmentCount: fc.integer({ min: 1, max: 4 }),
            embedDelayMs: fc.integer({ min: 1, max: 5 }),
            failPattern: fc.array(fc.boolean(), { minLength: 1, maxLength: 6 }),
            loggerThrows: fc.boolean(),
          }),
          async (cfg) => {
            const segments: StubSegment[] = Array.from({ length: cfg.segmentCount }, (_, i) => ({
              id: `seg-${String(i).padStart(3, "0")}`,
              meeting_id: i % 2 === 0 ? "m-1" : "m-2",
              workspace_id: "00000000-0000-4000-8000-000000000001",
              text: `Texto ${i}`,
            }));

            let inFlight = 0;
            let maxInFlight = 0;
            let callIndex = 0;
            let closeResolved = false;
            let embedStartedAfterClose = false;

            const provider: EmbeddingProvider = {
              modelVersion: EMBEDDING_MODEL.modelVersion,
              async embed(texts) {
                if (closeResolved) {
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

            // Executa TODA a sequência gerada no mesmo turno síncrono (sem await intermediário).
            const pending: Array<Promise<unknown>> = [];
            const settledBackfillIds = new Set<number>();
            const idleAssertions: Array<{
              expectedBackfills: number[];
              observedInFlight: number;
              observedSettled: Set<number>;
            }> = [];
            const closeAssertions: Array<{ observedInFlight: number }> = [];
            let nextBackfillId = 0;
            const startedBackfills: number[] = [];

            for (const op of cfg.ops) {
              if (op.kind === "backfill") {
                const id = nextBackfillId;
                nextBackfillId += 1;
                startedBackfills.push(id);
                pending.push(
                  indexer.backfill().then((res) => {
                    settledBackfillIds.add(id);
                    return res;
                  }),
                );
              } else if (op.kind === "schedule") {
                indexer.schedule(op.meetingId);
              } else if (op.kind === "whenIdle") {
                const expectedBackfills = [...startedBackfills];
                pending.push(
                  indexer.whenIdle().then(() => {
                    idleAssertions.push({
                      expectedBackfills,
                      observedInFlight: inFlight,
                      observedSettled: new Set(settledBackfillIds),
                    });
                  }),
                );
              } else {
                pending.push(
                  indexer.close().then(() => {
                    closeResolved = true;
                    closeAssertions.push({ observedInFlight: inFlight });
                  }),
                );
              }
            }

            await Promise.all(pending);

            // 1. Nenhuma passada concorre na inferência (backfill x backfill, schedule x backfill).
            expect(maxInFlight).toBeLessThanOrEqual(1);
            expect(inFlight).toBe(0);

            // 2. Toda barreira whenIdle() só resolve sem inferência ativa e após todos os backfills anteriores.
            for (const check of idleAssertions) {
              expect(check.observedInFlight).toBe(0);
              for (const id of check.expectedBackfills) {
                expect(check.observedSettled.has(id)).toBe(true);
              }
            }

            // 3. Todo close() só resolve com inFlight === 0 e nenhum embed inicia depois.
            for (const check of closeAssertions) {
              expect(check.observedInFlight).toBe(0);
            }
            expect(embedStartedAfterClose).toBe(false);

            // Drena e encerra com segurança caso a sequência não tenha chamado close().
            await indexer.close();
            closeResolved = true;
            expect(inFlight).toBe(0);
            const afterClose = await indexer.backfill();
            expect(afterClose).toEqual({ indexed: 0, skipped: 0, failed: 0 });
            indexer.schedule("m-1");
            await indexer.whenIdle();
            expect(embedStartedAfterClose).toBe(false);
          },
        ),
        { numRuns: 50 },
      );

      await new Promise((r) => setTimeout(r, 10));
      expect(rejections).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });
});
