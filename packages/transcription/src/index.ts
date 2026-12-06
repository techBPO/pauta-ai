export { deduplicateWordWindows, type TimedWord } from "./dedup.ts";
export {
  assertCloudProviderAllowed,
  buildDeepgramListenUrl,
  calculateBillableDurationMs,
  createDefaultDeepgramConfig,
  type DeepgramConfig,
  MAX_DEEPGRAM_RECOVERY_RATE,
} from "./deepgram.ts";
export type {
  AudioFrame,
  LocalWhisperModel,
  TranscriptionConfig,
  TranscriptionProvider,
} from "./provider.ts";
export { isMonotonicStream, validateMonotonicStream } from "./timestamps.ts";
