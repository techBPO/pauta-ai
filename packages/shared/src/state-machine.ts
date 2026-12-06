import type { MeetingFailureStage, MeetingStatus } from "./meeting.ts";

export interface MeetingState {
  status: MeetingStatus;
  failedStage: MeetingFailureStage | null;
}

export type MeetingEvent =
  | { type: "START" }
  | { type: "PAUSE" }
  | { type: "RESUME" }
  | { type: "FINISH" }
  | { type: "COMPLETE_TRANSCRIPTION" }
  | { type: "FAIL"; stage: MeetingFailureStage }
  | { type: "RETRY" };

const ALLOWED_TRANSITIONS: Record<MeetingStatus, readonly MeetingStatus[]> = {
  draft: ["recording", "failed"],
  recording: ["paused", "finalizing", "failed"],
  paused: ["recording", "finalizing", "failed"],
  finalizing: ["transcribed", "failed"],
  transcribed: [],
  failed: ["recording", "finalizing"],
};

export function createInitialMeetingState(): MeetingState {
  return { status: "draft", failedStage: null };
}

export function canTransitionMeetingStatus(from: MeetingStatus, to: MeetingStatus): boolean {
  return ALLOWED_TRANSITIONS[from].includes(to);
}

export function transitionMeetingState(current: MeetingState, event: MeetingEvent): MeetingState {
  if (event.type === "FAIL") {
    if (!canTransitionMeetingStatus(current.status, "failed")) {
      throw new Error(`Transição inválida: ${current.status} -> failed`);
    }
    return { status: "failed", failedStage: event.stage };
  }

  switch (event.type) {
    case "START": {
      if (current.status !== "draft") {
        throw new Error(`Transição inválida: START em ${current.status}`);
      }
      return { status: "recording", failedStage: null };
    }
    case "PAUSE": {
      if (current.status !== "recording") {
        throw new Error(`Transição inválida: PAUSE em ${current.status}`);
      }
      return { status: "paused", failedStage: null };
    }
    case "RESUME": {
      if (current.status !== "paused") {
        throw new Error(`Transição inválida: RESUME em ${current.status}`);
      }
      return { status: "recording", failedStage: null };
    }
    case "FINISH": {
      if (current.status !== "recording" && current.status !== "paused") {
        throw new Error(`Transição inválida: FINISH em ${current.status}`);
      }
      return { status: "finalizing", failedStage: null };
    }
    case "COMPLETE_TRANSCRIPTION": {
      if (current.status !== "finalizing") {
        throw new Error(`Transição inválida: COMPLETE_TRANSCRIPTION em ${current.status}`);
      }
      return { status: "transcribed", failedStage: null };
    }
    case "RETRY": {
      if (current.status !== "failed" || current.failedStage === null) {
        throw new Error(`Transição inválida: RETRY em ${current.status}`);
      }
      const nextStatus: MeetingStatus =
        current.failedStage === "finalization" || current.failedStage === "persistence"
          ? "finalizing"
          : "recording";
      return { status: nextStatus, failedStage: null };
    }
  }
}
