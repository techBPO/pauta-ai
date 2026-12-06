export { deduplicateWordWindows, type TimedWord } from "./dedup.ts";
export type {
  AudioFrame,
  LocalWhisperModel,
  TranscriptionConfig,
  TranscriptionProvider,
} from "./provider.ts";
export { isMonotonicStream, validateMonotonicStream } from "./timestamps.ts";
