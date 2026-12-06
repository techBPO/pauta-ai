export const MEETING_STATUSES = [
  "draft",
  "recording",
  "paused",
  "finalizing",
  "transcribed",
  "failed",
] as const;

export type MeetingStatus = (typeof MEETING_STATUSES)[number];

export type MeetingFailureStage = "capture" | "transcription" | "finalization" | "persistence";

export type AudioSource = "microphone" | "system" | "mixed";

export type CaptureGapKind = "discontinuity" | "timestamp_error" | "device_change" | "stream_drop";

export interface CaptureGap {
  id: string;
  meetingId: string;
  kind: CaptureGapKind;
  source: Exclude<AudioSource, "mixed">;
  startMs: number;
  durationMs: number;
  reason: string;
}

export interface TranscriptSegment {
  id: string;
  startMs: number;
  endMs: number;
  text: string;
  source: AudioSource;
  speakerId?: string;
  final: boolean;
}

export interface Meeting {
  id: string;
  title: string;
  status: MeetingStatus;
  failedStage: MeetingFailureStage | null;
  startedAt: string;
  endedAt: string | null;
  durationMs: number;
  gapCount: number;
}
