import {
  MEETING_STATUSES,
  type MeetingFailureStage,
  type MeetingStatus,
  type WorkspaceRole,
} from "@pauta/shared";

const VALID_STATUSES = new Set<string>(MEETING_STATUSES);
const VALID_FAILURE_STAGES = new Set<string>([
  "capture",
  "transcription",
  "finalization",
  "persistence",
  "ai_processing",
]);

export interface MeetingCursor {
  startedAt: string;
  id: string;
}

export function encodeMeetingCursor(startedAt: Date, id: string): string {
  return Buffer.from(JSON.stringify({ startedAt: startedAt.toISOString(), id }), "utf8").toString(
    "base64url",
  );
}

export function decodeMeetingCursor(raw: string): MeetingCursor | null {
  if (!raw || raw.length > 512) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(Buffer.from(raw, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (typeof parsed !== "object" || parsed === null) return null;
  const { startedAt, id } = parsed as { startedAt?: unknown; id?: unknown };
  if (typeof startedAt !== "string" || typeof id !== "string" || id.trim().length === 0) {
    return null;
  }
  const date = new Date(startedAt);
  if (Number.isNaN(date.getTime())) return null;
  return { startedAt: date.toISOString(), id };
}

export function isCoherentMeetingStatus(
  status: MeetingStatus | string,
  failedStage: MeetingFailureStage | string | null,
): boolean {
  if (!VALID_STATUSES.has(status)) return false;
  if (status === "failed") {
    return failedStage !== null && VALID_FAILURE_STAGES.has(failedStage);
  }
  return failedStage === null;
}

export type OptimisticRevisionVerdict = "apply" | "noop" | "conflict";

/**
 * Avalia controle de concorrência otimista com suporte a retry idempotente:
 * - `baseRevision === currentRevision`: aplica mudança (ou `noop` se payload idêntico).
 * - Retry de resposta perdida (`baseRevision === currentRevision - 1` e payload idêntico) ou
 *   retry de criação inicial (`baseRevision === undefined && currentRevision === 1` e payload idêntico): `noop`.
 * - Qualquer outro caso com divergência ou revisão obsoleta/futura: `conflict` (409 stale_revision).
 */
export function evaluateOptimisticRevision(params: {
  currentRevision: number;
  baseRevision: number | undefined;
  samePayload: boolean;
}): OptimisticRevisionVerdict {
  const { currentRevision, baseRevision, samePayload } = params;

  if (baseRevision === currentRevision) {
    return samePayload ? "noop" : "apply";
  }

  if (
    samePayload &&
    ((baseRevision === undefined && currentRevision === 1) || baseRevision === currentRevision - 1)
  ) {
    return "noop";
  }

  return "conflict";
}

export interface SegmentTimingInput {
  id: string;
  source: string;
  startMs: number;
  endMs: number;
}

export const PG_INT_MAX = 2_147_483_647;

export type TombstoneOutcome = "not_found" | "forbidden" | "gone";

/**
 * Decide qual status HTTP retornar quando uma reunião está ausente (podendo ter tombstone):
 * - Nunca revela `410 gone` a quem não foi o autor da exclusão no workspace alvo ou não é
 *   mais membro ativo (ex-membro, outro tenant ou terceiro no mesmo workspace -> `404 not_found`).
 * - Se o próprio autor foi rebaixado para `viewer`, devolve `403 forbidden`.
 * - Só devolve `410 gone` quando há tombstone + auditoria do próprio autor no workspace alvo +
 *   membership ativa com papel de escrita (`owner`, `admin`, `member`).
 */
export function evaluateTombstoneAccess(params: {
  hasTombstone: boolean;
  auditMatchesActorWorkspace: boolean;
  actorRoleInAuditWorkspace: WorkspaceRole | null;
}): TombstoneOutcome {
  if (!params.hasTombstone || !params.auditMatchesActorWorkspace) {
    return "not_found";
  }
  if (params.actorRoleInAuditWorkspace === null) {
    return "not_found";
  }
  if (params.actorRoleInAuditWorkspace === "viewer") {
    return "forbidden";
  }
  return "gone";
}

export function validateSegmentBatch(
  segments: readonly SegmentTimingInput[],
): { ok: true } | { ok: false; reason: string } {
  const lastStartBySource = new Map<string, number>();

  for (const seg of segments) {
    if (!Number.isInteger(seg.startMs) || !Number.isInteger(seg.endMs)) {
      return { ok: false, reason: "Timestamps de segmento devem ser inteiros (INV-02)." };
    }
    if (seg.startMs < 0 || seg.endMs > PG_INT_MAX || seg.startMs > seg.endMs) {
      return {
        ok: false,
        reason: `Segmento ${seg.id}: startMs (${seg.startMs}) deve satisfazer 0 <= startMs <= endMs <= ${PG_INT_MAX}.`,
      };
    }
    const prevStart = lastStartBySource.get(seg.source);
    if (prevStart !== undefined && seg.startMs < prevStart) {
      return {
        ok: false,
        reason: `Stream "${seg.source}" não é monotônico em ${seg.id} (${seg.startMs} < ${prevStart}) (INV-02).`,
      };
    }
    lastStartBySource.set(seg.source, seg.startMs);
  }

  return { ok: true };
}
