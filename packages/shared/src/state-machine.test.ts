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
  });

  it("permite encerrar diretamente a partir de paused", () => {
    const paused = { status: "paused" as const, failedStage: null };
    const next = transitionMeetingState(paused, { type: "FINISH" });
    expect(next).toEqual({ status: "finalizing", failedStage: null });
  });

  it("rejeita transições fora do grafo definido", () => {
    expect(canTransitionMeetingStatus("draft", "transcribed")).toBe(false);
    expect(canTransitionMeetingStatus("draft", "paused")).toBe(false);
    expect(canTransitionMeetingStatus("transcribed", "recording")).toBe(false);
    expect(canTransitionMeetingStatus("finalizing", "paused")).toBe(false);

    expect(() =>
      transitionMeetingState({ status: "draft", failedStage: null }, { type: "FINISH" }),
    ).toThrow();
  });

  it("guarda a etapa ao falhar e permite retry para a etapa correspondente", () => {
    const recording = { status: "recording" as const, failedStage: null };
    const failed = transitionMeetingState(recording, { type: "FAIL", stage: "capture" });
    expect(failed).toEqual({ status: "failed", failedStage: "capture" });

    const retried = transitionMeetingState(failed, { type: "RETRY" });
    expect(retried).toEqual({ status: "recording", failedStage: null });

    const failedFinalizing = transitionMeetingState(
      { status: "finalizing", failedStage: null },
      { type: "FAIL", stage: "finalization" },
    );
    expect(failedFinalizing).toEqual({ status: "failed", failedStage: "finalization" });
    expect(transitionMeetingState(failedFinalizing, { type: "RETRY" })).toEqual({
      status: "finalizing",
      failedStage: null,
    });
  });

  it("propriedade INV-06: toda transição aceita respeita o grafo e todo estado failed preserva failedStage", () => {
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
      "failed->recording",
      "failed->finalizing",
    ]);

    const eventArb = fc.oneof(
      fc.constant({ type: "START" as const }),
      fc.constant({ type: "PAUSE" as const }),
      fc.constant({ type: "RESUME" as const }),
      fc.constant({ type: "FINISH" as const }),
      fc.constant({ type: "COMPLETE_TRANSCRIPTION" as const }),
      fc.constant({ type: "RETRY" as const }),
      fc
        .constantFrom(
          "capture" as const,
          "transcription" as const,
          "finalization" as const,
          "persistence" as const,
        )
        .map((stage) => ({ type: "FAIL" as const, stage })),
    );

    fc.assert(
      fc.property(fc.array(eventArb, { minLength: 1, maxLength: 25 }), (events) => {
        let state = createInitialMeetingState();

        for (const event of events) {
          const prevStatus = state.status;
          try {
            const next = transitionMeetingState(state, event);
            expect(MEETING_STATUSES).toContain(next.status);
            expect(allowedEdges.has(`${prevStatus}->${next.status}`)).toBe(true);
            expect(canTransitionMeetingStatus(prevStatus, next.status)).toBe(true);

            if (next.status === "failed") {
              expect(next.failedStage).not.toBeNull();
            } else {
              expect(next.failedStage).toBeNull();
            }
            state = next;
          } catch {
            // Transição inválida rejeitada sem corromper o estado anterior.
            expect(state.status).toBe(prevStatus);
          }
        }
      }),
      { numRuns: 200 },
    );
  });
});
