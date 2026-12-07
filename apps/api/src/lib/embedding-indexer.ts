import { acquireMeetingAdvisoryLock, type PrismaClient } from "@pauta/database";
import { EMBEDDING_MODEL, formatPgVector, type SafeLogger } from "@pauta/shared";
import {
  contentSha256,
  type EmbeddingProvider,
  embeddingErrorCode,
  embedValidated,
} from "./embeddings.ts";

/** Lote padrão e teto rígido de segmentos por inferência e por gravação. */
export const EMBEDDING_BATCH_DEFAULT = 32;
export const EMBEDDING_BATCH_MAX = 64;

export interface IndexRunResult {
  /** Vetores gravados (novos ou com conteúdo de origem divergente). */
  indexed: number;
  /** Segmentos vetorizados, mas descartados na gravação (excluídos, parciais ou alterados). */
  skipped: number;
  /** Segmentos cuja inferência falhou; continuam pesquisáveis pelo texto. */
  failed: number;
}

export interface EmbeddingIndexer {
  /** Agenda uma passada incremental (de uma reunião ou de tudo) sem bloquear quem chama. */
  schedule(meetingId?: string): void;
  /** Passada completa, reexecutável e idempotente sobre todos os segmentos finais pendentes. */
  backfill(): Promise<IndexRunResult>;
  /** Resolve quando não há passada em andamento nem agendada. */
  whenIdle(): Promise<void>;
  /** Para de aceitar trabalho e espera a passada em andamento terminar. */
  close(): Promise<void>;
}

interface PendingRow {
  id: string;
  meeting_id: string;
  workspace_id: string;
  text: string;
}

/**
 * Preenche `segment_embeddings` a partir dos segmentos finais. Nunca segura lock durante a
 * inferência: lê um lote sem lock, vetoriza na CPU e só então grava, por reunião, sob o
 * mesmo advisory lock de `PUT`/`DELETE`/purga. A gravação confere que o segmento continua
 * existindo, final, na mesma reunião e workspace e com o mesmo SHA-256 de conteúdo; senão
 * descarta o vetor, sem ressuscitar derivado de conteúdo apagado.
 *
 * Falhas são registradas só com código e contagens (INV-12): nunca texto ou vetor.
 */
export function createEmbeddingIndexer(deps: {
  prisma: PrismaClient;
  provider: EmbeddingProvider;
  logger: SafeLogger;
  batchSize?: number;
}): EmbeddingIndexer {
  const { prisma, provider, logger } = deps;
  const batchSize = Math.max(
    1,
    Math.min(EMBEDDING_BATCH_MAX, Math.trunc(deps.batchSize ?? EMBEDDING_BATCH_DEFAULT)),
  );
  const modelVersion = provider.modelVersion;

  let closed = false;
  let pendingAll = false;
  const pendingMeetings = new Set<string>();
  let worker: Promise<void> | null = null;
  const activePasses = new Set<Promise<unknown>>();

  function trackPass<T>(promise: Promise<T>): Promise<T> {
    activePasses.add(promise);
    const cleanup = () => {
      activePasses.delete(promise);
    };
    promise.then(cleanup, cleanup);
    return promise;
  }

  async function waitActiveWork(): Promise<void> {
    while (worker || activePasses.size > 0) {
      if (worker) await worker;
      if (activePasses.size > 0) {
        await Promise.allSettled([...activePasses]);
      }
    }
  }

  function safeLog(emit: () => void): void {
    try {
      emit();
    } catch {
      // Falha do destino de log nunca pode gerar rejeição não tratada no worker.
    }
  }

  async function readBatch(cursor: string, meetingId: string | null): Promise<PendingRow[]> {
    return prisma.$queryRaw<PendingRow[]>`
      SELECT s.id, s.meeting_id, m.workspace_id::text AS workspace_id, s.text
      FROM transcript_segments s
      JOIN meetings m ON m.id = s.meeting_id
      LEFT JOIN segment_embeddings se
        ON se.segment_id = s.id AND se.model_version = ${modelVersion}
      WHERE s.final = true
        AND s.id > ${cursor}
        AND (${meetingId}::text IS NULL OR s.meeting_id = ${meetingId}::text)
        AND (
          se.segment_id IS NULL
          OR se.content_sha256 <> encode(sha256(convert_to(s.text, 'UTF8')), 'hex')
        )
      ORDER BY s.id ASC
      LIMIT ${batchSize}
    `;
  }

  async function writeMeeting(
    meetingId: string,
    workspaceId: string,
    items: Array<{ id: string; vector: string; sha: string }>,
  ): Promise<number> {
    return prisma.$transaction(async (tx) => {
      // Serializa com `DELETE /v1/meetings/:id`, purga de workspace e sync de segmentos.
      await acquireMeetingAdvisoryLock(tx, meetingId);
      return tx.$executeRaw`
        INSERT INTO segment_embeddings (segment_id, model_version, embedding, content_sha256)
        SELECT s.id, ${modelVersion}, v.embedding::vector(384), v.sha
        FROM unnest(
          ${items.map((i) => i.id)}::text[],
          ${items.map((i) => i.vector)}::text[],
          ${items.map((i) => i.sha)}::text[]
        ) AS v(segment_id, embedding, sha)
        JOIN transcript_segments s ON s.id = v.segment_id
        JOIN meetings m ON m.id = s.meeting_id
        WHERE s.meeting_id = ${meetingId}
          AND m.workspace_id = ${workspaceId}::uuid
          AND s.final = true
          AND encode(sha256(convert_to(s.text, 'UTF8')), 'hex') = v.sha
        ON CONFLICT (segment_id, model_version) DO UPDATE
          SET embedding = EXCLUDED.embedding,
              content_sha256 = EXCLUDED.content_sha256,
              updated_at = CURRENT_TIMESTAMP
          WHERE segment_embeddings.content_sha256 <> EXCLUDED.content_sha256
      `;
    });
  }

  async function runPass(meetingId: string | null): Promise<IndexRunResult> {
    const result: IndexRunResult = { indexed: 0, skipped: 0, failed: 0 };
    // Cursor por ID: cada passada visita cada segmento pendente uma vez, mesmo com falhas.
    let cursor = "";
    while (!closed) {
      const rows = await readBatch(cursor, meetingId);
      const last = rows[rows.length - 1];
      if (!last) break;
      cursor = last.id;

      let vectors: Float32Array[];
      try {
        // Sem lock e sem transação aberta durante a CPU.
        vectors = await embedValidated(
          provider,
          rows.map((r) => `${EMBEDDING_MODEL.segmentPrefix}${r.text}`),
        );
      } catch (err) {
        result.failed += rows.length;
        safeLog(() =>
          logger.warn("embedding.index.failed", {
            errorCode: embeddingErrorCode(err),
            batch: rows.length,
            modelVersion,
          }),
        );
        continue;
      }

      const byMeeting = new Map<
        string,
        { workspaceId: string; items: Array<{ id: string; vector: string; sha: string }> }
      >();
      for (const [i, row] of rows.entries()) {
        const vector = vectors[i];
        if (!vector) continue;
        const group = byMeeting.get(row.meeting_id) ?? {
          workspaceId: row.workspace_id,
          items: [],
        };
        group.items.push({
          id: row.id,
          vector: formatPgVector(vector),
          sha: contentSha256(row.text),
        });
        byMeeting.set(row.meeting_id, group);
      }
      for (const [groupMeetingId, group] of [...byMeeting.entries()].sort(([a], [b]) =>
        a < b ? -1 : a > b ? 1 : 0,
      )) {
        const written = await writeMeeting(groupMeetingId, group.workspaceId, group.items);
        result.indexed += written;
        result.skipped += group.items.length - written;
      }
    }
    return result;
  }

  function startWorker(): void {
    if (worker || closed) return;
    worker = (async () => {
      while (!closed && (pendingAll || pendingMeetings.size > 0)) {
        let scope: string | null;
        if (pendingAll) {
          pendingAll = false;
          pendingMeetings.clear();
          scope = null;
        } else {
          const next = pendingMeetings.values().next().value as string;
          pendingMeetings.delete(next);
          scope = next;
        }
        try {
          const result = await runPass(scope);
          if (result.indexed > 0 || result.failed > 0) {
            safeLog(() => logger.info("embedding.index.completed", { ...result, modelVersion }));
          }
        } catch (err) {
          // Erro de banco na passada: registra e segue; a próxima passada retoma o pendente.
          safeLog(() =>
            logger.error("embedding.index.error", { errorCode: embeddingErrorCode(err) }),
          );
        }
      }
    })()
      .catch(() => {
        // Garantia terminal contra unhandledRejection em qualquer caminho inesperado.
      })
      .finally(() => {
        worker = null;
        if (!closed && (pendingAll || pendingMeetings.size > 0)) startWorker();
      });
  }

  return {
    schedule(meetingId?: string) {
      if (closed) return;
      if (meetingId === undefined) pendingAll = true;
      else pendingMeetings.add(meetingId);
      startWorker();
    },
    backfill() {
      if (closed) return Promise.resolve({ indexed: 0, skipped: 0, failed: 0 });
      // Captura o trabalho já registrado e insere esta passada em `activePasses` sincronamente
      // antes do primeiro `await`, garantindo que `whenIdle()`/`close()` no mesmo turno aguardem
      // esta execução e que dois `backfill()` simultâneos rodem em série.
      const prevWorker = worker;
      const prevPasses = [...activePasses];
      const run = (async () => {
        if (prevWorker) await prevWorker;
        if (prevPasses.length > 0) await Promise.allSettled(prevPasses);
        while (worker) await worker;
        if (closed) return { indexed: 0, skipped: 0, failed: 0 };
        return runPass(null);
      })();
      return trackPass(run);
    },
    async whenIdle() {
      await waitActiveWork();
    },
    async close() {
      closed = true;
      await waitActiveWork();
    },
  };
}
