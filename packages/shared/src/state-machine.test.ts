import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  canTransitionMeetingStatus,
  createInitialMeetingState,
  MEETING_STATUSES,
  transitionMeetingState,
} from "./index.ts";

describe("Meeting state machine (INV-06)", () => {
  it("segue o caminho feliz completo: draft -> recording -> paused -> recording -> finalizing -> transcribed", () => {
    let state = createInitialMeetingState();
    expect(state).toEqual({ status: "draft", failedStage: null });

    state = transitionMeetingState(state, { type: "START" });
    expect(state).toEqual({ status: "recording", failedStage: null });

    state = transitionMeetingState(state, { type: "PAUSE" });
    expect(state).toEqual({ status: "paused", failedStage: null });

    state = transitionMeetingState(state, { type: "RESUME" });
    expect(state).toEqual({ status: "recording", failedStage: null });

    state = transitionMeetingState(state, { type: "FINISH" });
    expect(state).toEqual({ status: "finalizing", failedStage: null });

    state = transitionMeetingState(state, { type: "COMPLETE_TRANSCRIPTION" });
    expect(state).toEqual({ status: "transcribed", failedStage: null });

    state = transitionMeetingState(state, { type: "START_AI_PROCESSING" });
    expect(state).toEqual({ status: "processing", failedStage: null });

    state = transitionMeetingState(state, { type: "COMPLETE_AI_PROCESSING" });
    expect(state).toEqual({ status: "ready", failedStage: null });

    // Reprocessamento manual a partir de ready
    state = transitionMeetingState(state, { type: "START_AI_PROCESSING" });
    expect(state).toEqual({ status: "processing", failedStage: null });
  });

  it("permite encerrar diretamente a partir de paused", () => {
    const paused = { status: "paused" as const, failedStage: null };
    const next = transitionMeetingState(paused, { type: "FINISH" });
    expect(next).toEqual({ status: "finalizing", failedStage: null });
  });

  it("rejeita transições fora do grafo, incluindo FAIL a partir de transcribed e failed", () => {
    expect(canTransitionMeetingStatus("draft", "transcribed")).toBe(false);
    expect(canTransitionMeetingStatus("draft", "paused")).toBe(false);
    expect(canTransitionMeetingStatus("transcribed", "recording")).toBe(false);
    expect(canTransitionMeetingStatus("transcribed", "failed")).toBe(false);
    expect(canTransitionMeetingStatus("failed", "failed")).toBe(false);
    expect(canTransitionMeetingStatus("finalizing", "paused")).toBe(false);

    expect(() =>
      transitionMeetingState({ status: "draft", failedStage: null }, { type: "FINISH" }),
    ).toThrow();
    expect(() =>
      transitionMeetingState(
        { status: "transcribed", failedStage: null },
        { type: "FAIL", stage: "persistence" },
      ),
    ).toThrow();
    expect(() =>
      transitionMeetingState(
        { status: "failed", failedStage: "capture" },
        { type: "FAIL", stage: "transcription" },
      ),
    ).toThrow();
  });

  it("guarda a etapa ao falhar e permite retry para todas as etapas de falha", () => {
    const expectedRetryStatus = {
      capture: "recording",
      transcription: "recording",
      finalization: "finalizing",
      persistence: "finalizing",
      ai_processing: "processing",
    } as const;

    for (const [stage, expectedStatus] of Object.entries(expectedRetryStatus)) {
      const typedStage = stage as keyof typeof expectedRetryStatus;
      const fromStatus =
        typedStage === "ai_processing" ? ("processing" as const) : ("recording" as const);
      const failed = transitionMeetingState(
        { status: fromStatus, failedStage: null },
        { type: "FAIL", stage: typedStage },
      );
      expect(failed).toEqual({ status: "failed", failedStage: typedStage });

      const retried = transitionMeetingState(failed, { type: "RETRY" });
      expect(retried).toEqual({ status: expectedStatus, failedStage: null });
    }
  });

  it("propriedade INV-06: toda transição aceita respeita o grafo e todo estado failed preserva a etapa exata", () => {
    const allowedEdges = new Set([
      "draft->recording",
      "draft->failed",
      "recording->paused",
      "recording->finalizing",
      "recording->failed",
      "paused->recording",
      "paused->finalizing",
      "paused->failed",
      "finalizing->transcribed",
      "finalizing->failed",
      "transcribed->processing",
      "processing->ready",
      "processing->failed",
      "ready->processing",
      "failed->recording",
      "failed->finalizing",
      "failed->processing",
    ]);

    const eventArb = fc.oneof(
      fc.constant({ type: "START" as const }),
      fc.constant({ type: "PAUSE" as const }),
      fc.constant({ type: "RESUME" as const }),
      fc.constant({ type: "FINISH" as const }),
      fc.constant({ type: "COMPLETE_TRANSCRIPTION" as const }),
      fc.constant({ type: "START_AI_PROCESSING" as const }),
      fc.constant({ type: "COMPLETE_AI_PROCESSING" as const }),
      fc.constant({ type: "RETRY" as const }),
      fc
        .constantFrom(
          "capture" as const,
          "transcription" as const,
          "finalization" as const,
          "persistence" as const,
          "ai_processing" as const,
        )
        .map((stage) => ({ type: "FAIL" as const, stage })),
    );

    fc.assert(
      fc.property(fc.array(eventArb, { minLength: 1, maxLength: 25 }), (events) => {
        let state = createInitialMeetingState();

        for (const event of events) {
          const prevStatus = state.status;
          let next: typeof state | null = null;
          let threw = false;

          try {
            next = transitionMeetingState(state, event);
          } catch {
            threw = true;
          }

          if (threw) {
            expect(state.status).toBe(prevStatus);
            continue;
          }

          expect(next).not.toBeNull();
          if (!next) continue;

          expect(MEETING_STATUSES).toContain(next.status);
          expect(allowedEdges.has(`${prevStatus}->${next.status}`)).toBe(true);
          expect(canTransitionMeetingStatus(prevStatus, next.status)).toBe(true);

          if (event.type === "FAIL") {
            expect(next.status).toBe("failed");
            expect(next.failedStage).toBe(event.stage);
          } else {
            expect(next.failedStage).toBeNull();
          }

          state = next;
        }
      }),
      { numRuns: 200 },
    );
  });
});
