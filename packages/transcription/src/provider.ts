import type { AudioSource, TranscriptSegment } from "@pauta/shared";

export interface AudioFrame {
  source: Exclude<AudioSource, "mixed">;
  sampleRate: 16000;
  channels: 1;
  timestampMs: number;
  pcm16: Int16Array;
}

export type LocalWhisperModel = "base" | "small" | "medium" | "turbo";

export interface TranscriptionConfig {
  language: "pt-BR" | "pt";
  model: LocalWhisperModel;
  mode: "live" | "post-meeting";
}

export interface TranscriptionProvider {
  start(config: TranscriptionConfig): Promise<void>;
  pushAudio(frame: AudioFrame): Promise<void>;
  segments(): AsyncIterable<TranscriptSegment>;
  stop(): Promise<void>;
}
