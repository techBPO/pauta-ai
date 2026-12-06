export const MEETING_STATUSES = [
  "draft",
  "recording",
  "paused",
  "finalizing",
  "transcribed",
  "processing",
  "ready",
  "failed",
] as const;

export type MeetingStatus = (typeof MEETING_STATUSES)[number];

export type MeetingFailureStage =
  | "capture"
  | "transcription"
  | "finalization"
  | "persistence"
  | "ai_processing";

export type AudioSource = "microphone" | "system";

export const STT_PROVIDERS = ["local_whisper", "deepgram"] as const;
export type SttProvider = (typeof STT_PROVIDERS)[number];

export const DEEPGRAM_REGIONS = ["us", "eu"] as const;
export type DeepgramRegion = (typeof DEEPGRAM_REGIONS)[number];

export type CaptureGapKind =
  | "discontinuity"
  | "timestamp_error"
  | "device_change"
  | "stream_drop"
  | "network_drop";

export interface CaptureGap {
  id: string;
  meetingId: string;
  kind: CaptureGapKind;
  source: AudioSource;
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
  sttProvider?: SttProvider;
  billableDurationMs?: number;
}
