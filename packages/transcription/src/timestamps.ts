import type { TranscriptSegment } from "@pauta/shared";

export function isMonotonicStream(segments: readonly TranscriptSegment[]): boolean {
  let prevStartMs = -1;
  for (const segment of segments) {
    if (segment.startMs < 0 || segment.endMs < segment.startMs) {
      return false;
    }
    if (segment.startMs < prevStartMs) {
      return false;
    }
    prevStartMs = segment.startMs;
  }
  return true;
}

export function validateMonotonicStream(segments: readonly TranscriptSegment[]): void {
  let prevStartMs = -1;
  for (const segment of segments) {
    if (segment.startMs < 0 || segment.endMs < segment.startMs) {
      throw new Error(
        `INV-02 violada no segmento ${segment.id}: startMs (${segment.startMs}) > endMs (${segment.endMs}) ou negativo`,
      );
    }
    if (segment.startMs < prevStartMs) {
      throw new Error(
        `INV-02 violada no segmento ${segment.id}: startMs (${segment.startMs}) < anterior (${prevStartMs})`,
      );
    }
    prevStartMs = segment.startMs;
  }
}
