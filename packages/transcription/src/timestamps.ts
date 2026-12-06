import type { TranscriptSegment } from "@pauta/shared";

function isValidRange(startMs: number, endMs: number): boolean {
  return Number.isFinite(startMs) && Number.isFinite(endMs) && startMs >= 0 && endMs >= startMs;
}

export function isMonotonicStream(segments: readonly TranscriptSegment[]): boolean {
  let prevStartMs = -1;
  for (const segment of segments) {
    if (!isValidRange(segment.startMs, segment.endMs)) {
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
    if (!isValidRange(segment.startMs, segment.endMs)) {
      throw new Error(
        `INV-02 violada no segmento ${segment.id}: timestamps inválidos (${segment.startMs}..${segment.endMs})`,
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
