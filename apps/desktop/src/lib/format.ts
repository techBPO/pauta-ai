import type { CaptureGap, CaptureGapKind, MeetingStatus, TranscriptSegment } from "@pauta/shared";

export function formatDurationMs(ms: number): string {
  const safe = Number.isFinite(ms) && ms > 0 ? Math.floor(ms / 1000) : 0;
  const hours = Math.floor(safe / 3600);
  const minutes = Math.floor((safe % 3600) / 60);
  const seconds = safe % 60;
  const mm = String(minutes).padStart(2, "0");
  const ss = String(seconds).padStart(2, "0");
  if (hours > 0) {
    return `${hours}:${mm}:${ss}`;
  }
  return `${mm}:${ss}`;
}

export function formatBytesMb(bytes: number): string {
  const mb = Math.max(0, bytes) / (1024 * 1024);
  return `${Math.round(mb)} MB`;
}

export function formatMeetingDate(isoUtc: string): string {
  const date = new Date(isoUtc);
  if (Number.isNaN(date.getTime())) {
    return isoUtc;
  }
  return new Intl.DateTimeFormat("pt-BR", {
    day: "2-digit",
    month: "short",
    hour: "2-digit",
    minute: "2-digit",
  }).format(date);
}

export function formatStatusLabel(status: MeetingStatus, interrupted: boolean): string {
  if (status === "failed" && interrupted) {
    return "Interrompida";
  }
  switch (status) {
    case "draft":
      return "Rascunho";
    case "recording":
      return "Gravando";
    case "paused":
      return "Pausada";
    case "finalizing":
      return "Finalizando";
    case "transcribed":
      return "Transcrita";
    case "processing":
      return "Processando IA";
    case "ready":
      return "Pronta";
    case "failed":
      return "Falha";
  }
}

export function formatGapKind(kind: CaptureGapKind): string {
  switch (kind) {
    case "device_change":
      return "troca de dispositivo";
    case "discontinuity":
      return "descontinuidade na captura";
    case "timestamp_error":
      return "erro de timestamp";
    case "stream_drop":
      return "queda momentânea de stream";
    case "network_drop":
      return "queda de rede na transcrição em nuvem";
  }
}

export function formatGapSummary(gap: CaptureGap): string {
  const sourceLabel = gap.source === "microphone" ? "microfone" : "áudio do sistema";
  const reason =
    gap.kind === "network_drop"
      ? formatGapKind(gap.kind)
      : gap.reason.trim() || formatGapKind(gap.kind);
  return `Lacuna de ${gap.durationMs} ms (${sourceLabel} · ${reason})`;
}

export const AUDIO_SOURCE_SPEAKER_LABELS = {
  microphone: "Você",
  system: "Remoto",
} as const;

export function formatSpeakerSource(source: "microphone" | "system"): "Você" | "Remoto" {
  return AUDIO_SOURCE_SPEAKER_LABELS[source];
}

export function formatTranscriptForCopy(segments: readonly TranscriptSegment[]): string {
  return segments
    .map((seg) => {
      const base = formatSpeakerSource(seg.source);
      const speaker = seg.speakerId ? `${base} · ${seg.speakerId}` : base;
      return `[${formatDurationMs(seg.startMs)}] ${speaker}: ${seg.text}`;
    })
    .join("\n");
}

export function dbfsToMeterPercent(dbfs: number): number {
  if (!Number.isFinite(dbfs) || dbfs <= -60) {
    return 0;
  }
  if (dbfs >= 0) {
    return 100;
  }
  return Math.round(((dbfs + 60) / 60) * 100);
}
