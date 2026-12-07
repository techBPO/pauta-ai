import {
  MEETING_STATUSES,
  type MeetingFailureStage,
  type MeetingStatus,
  WORKSPACE_ROLES,
  type WorkspaceRole,
} from "@pauta/shared";
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  decodeMeetingCursor,
  encodeMeetingCursor,
  evaluateOptimisticRevision,
  evaluateTombstoneAccess,
  isCoherentMeetingStatus,
  PG_INT_MAX,
  validateSegmentBatch,
} from "./meetings-sync.ts";

describe("meetings-sync helpers (unit & property tests)", () => {
  it("propriedade: cursor de paginação faz roundtrip fiel e rejeita entradas corrompidas", () => {
    fc.assert(
      fc.property(
        fc.date({
          min: new Date("2020-01-01T00:00:00.000Z"),
          max: new Date("2035-01-01T00:00:00.000Z"),
          noInvalidDate: true,
        }),
        fc.stringMatching(/^[A-Za-z0-9._-]{1,64}$/),
        (startedAt, id) => {
          const encoded = encodeMeetingCursor(startedAt, id);
          const decoded = decodeMeetingCursor(encoded);
          expect(decoded).toEqual({ startedAt: startedAt.toISOString(), id });
        },
      ),
      { numRuns: 100 },
    );

    expect(decodeMeetingCursor("")).toBeNull();
    expect(decodeMeetingCursor("nao-eh-json-base64")).toBeNull();
    expect(
      decodeMeetingCursor(encodeMeetingCursor(new Date("2026-12-06T00:00:00.000Z"), "   ")),
    ).toBeNull();
    expect(
      decodeMeetingCursor(
        Buffer.from(JSON.stringify({ startedAt: "invalid", id: "1" })).toString("base64url"),
      ),
    ).toBeNull();
    expect(
      decodeMeetingCursor(
        Buffer.from(JSON.stringify({ startedAt: "2026-12-06T00:00:00.000Z", id: "" })).toString(
          "base64url",
        ),
      ),
    ).toBeNull();
  });

  it("propriedade INV-06: isCoherentMeetingStatus exige failedStage se e somente se status === failed", () => {
    const stages: Array<MeetingFailureStage | null> = [
      "capture",
      "transcription",
      "finalization",
      "persistence",
      "ai_processing",
      null,
    ];

    fc.assert(
      fc.property(
        fc.constantFrom<MeetingStatus>(...MEETING_STATUSES),
        fc.constantFrom<MeetingFailureStage | null>(...stages),
        (status, failedStage) => {
          const expected = status === "failed" ? failedStage !== null : failedStage === null;
          expect(isCoherentMeetingStatus(status, failedStage)).toBe(expected);
        },
      ),
      { numRuns: 100 },
    );
  });

  it("propriedade INV-15: evaluateOptimisticRevision aceita retry idempotente e rejeita snapshot obsoleto divergente", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 50 }),
        fc.option(fc.integer({ min: 1, max: 55 }), { nil: undefined }),
        fc.boolean(),
        (currentRevision, baseRevision, samePayload) => {
          const verdict = evaluateOptimisticRevision({
            currentRevision,
            baseRevision,
            samePayload,
          });

          if (baseRevision === currentRevision) {
            expect(verdict).toBe(samePayload ? "noop" : "apply");
          } else if (
            samePayload &&
            ((baseRevision === undefined && currentRevision === 1) ||
              baseRevision === currentRevision - 1)
          ) {
            expect(verdict).toBe("noop");
          } else {
            expect(verdict).toBe("conflict");
          }
        },
      ),
      { numRuns: 200 },
    );
  });

  it("validateSegmentBatch aplica INV-02 (0 <= startMs <= endMs e monotonicidade por source)", () => {
    expect(
      validateSegmentBatch([
        { id: "s1", source: "microphone", startMs: 0, endMs: 1000 },
        { id: "s2", source: "system", startMs: 500, endMs: 1200 },
        { id: "s3", source: "microphone", startMs: 1000, endMs: 2500 },
      ]),
    ).toEqual({ ok: true });

    expect(
      validateSegmentBatch([{ id: "s1", source: "microphone", startMs: 2000, endMs: 1000 }]),
    ).toEqual({ ok: false, reason: expect.stringMatching(/startMs/) });

    expect(
      validateSegmentBatch([
        { id: "s1", source: "microphone", startMs: 2000, endMs: 3000 },
        { id: "s2", source: "microphone", startMs: 1500, endMs: 3500 },
      ]),
    ).toEqual({ ok: false, reason: expect.stringMatching(/monotônic/i) });

    // Limite PG_INT_MAX (2^31 - 1) evita overflow em colunas Int do PostgreSQL.
    fc.assert(
      fc.property(
        fc.integer({ min: PG_INT_MAX + 1, max: Number.MAX_SAFE_INTEGER }),
        (overflowMs) => {
          const res = validateSegmentBatch([
            { id: "s-over", source: "microphone", startMs: 0, endMs: overflowMs },
          ]);
          expect(res.ok).toBe(false);
        },
      ),
      { numRuns: 50 },
    );
  });

  it("propriedade INV-07/INV-11: evaluateTombstoneAccess nunca revela 410 a quem não é autor ativo com escrita", () => {
    const roles: Array<WorkspaceRole | null> = [...WORKSPACE_ROLES, null];

    fc.assert(
      fc.property(
        fc.boolean(),
        fc.boolean(),
        fc.constantFrom<WorkspaceRole | null>(...roles),
        (hasTombstone, auditMatchesActorWorkspace, actorRoleInAuditWorkspace) => {
          const outcome = evaluateTombstoneAccess({
            hasTombstone,
            auditMatchesActorWorkspace,
            actorRoleInAuditWorkspace,
          });

          if (!hasTombstone || !auditMatchesActorWorkspace || actorRoleInAuditWorkspace === null) {
            expect(outcome).toBe("not_found");
          } else if (actorRoleInAuditWorkspace === "viewer") {
            expect(outcome).toBe("forbidden");
          } else {
            expect(outcome).toBe("gone");
          }
        },
      ),
      { numRuns: 100 },
    );
  });
});
