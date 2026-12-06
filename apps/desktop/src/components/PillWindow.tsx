import { AlertTriangle, Maximize2, Pause, Play, Square } from "lucide-react";
import { useEffect, useState } from "react";
import { type DesktopBackend, extractErrorMessage, type MeetingDto } from "../lib/backend.ts";
import { formatDurationMs } from "../lib/format.ts";

export function PillWindow({ backend }: { backend: DesktopBackend }) {
  const [status, setStatus] = useState<MeetingDto["status"]>("recording");
  const [elapsedMs, setElapsedMs] = useState<number>(0);
  const [hasGap, setHasGap] = useState<boolean>(false);
  const [syncError, setSyncError] = useState<string | null>(null);

  useEffect(() => {
    let active = true;
    const unlisteners: Array<() => void> = [];

    const hydrate = async () => {
      try {
        const [appStatus, ms] = await Promise.all([
          backend.getAppStatus(),
          backend.recordingElapsedMs(),
        ]);
        if (!active) return;
        if (ms !== null) setElapsedMs(ms);
        if (appStatus.activeMeetingId) {
          const detail = await backend.getMeeting(appStatus.activeMeetingId);
          if (!active) return;
          setStatus(detail.meeting.status);
          if (ms === null) setElapsedMs(detail.meeting.durationMs);
          if (detail.gaps.length > 0 || detail.meeting.gapCount > 0) {
            setHasGap(true);
          }
        }
        setSyncError(null);
      } catch (err) {
        if (active) setSyncError(extractErrorMessage(err));
      }
    };

    void hydrate();

    const timer = window.setInterval(() => {
      void backend
        .recordingElapsedMs()
        .then((ms) => {
          if (active && ms !== null) setElapsedMs(ms);
        })
        .catch(() => {});
    }, 1000);

    void Promise.all([
      backend.onMeetingStatus((m) => {
        if (!active) return;
        setStatus(m.status);
        setElapsedMs(m.durationMs);
        if (m.status === "transcribed" || m.status === "draft") {
          setHasGap(false);
        }
      }),
      backend.onCaptureGap(() => {
        if (active) setHasGap(true);
      }),
    ]).then((fns) => {
      if (!active) {
        for (const fn of fns) fn();
        return;
      }
      unlisteners.push(...fns);
    });

    return () => {
      active = false;
      window.clearInterval(timer);
      for (const fn of unlisteners) fn();
    };
  }, [backend]);

  const isPaused = status === "paused";

  return (
    <div
      data-tauri-drag-region
      className="flex h-full w-full items-center justify-between gap-2 rounded-full border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs text-[var(--text-primary)] select-none"
    >
      <div className="flex items-center gap-2">
        <span
          className={`h-2 w-2 rounded-full ${
            isPaused ? "bg-[var(--warning)]" : "bg-[var(--danger)] animate-rec-pulse"
          }`}
        />
        <span className="font-mono-tabular font-medium">{formatDurationMs(elapsedMs)}</span>
        {isPaused && <span className="text-[var(--warning)]">Pausada</span>}
        {syncError && (
          <span
            role="alert"
            title={syncError}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--danger-tint)] px-2 py-0.5 text-[10px] font-medium text-[var(--danger)]"
          >
            Erro
          </span>
        )}
        {hasGap && (
          <button
            type="button"
            onClick={() => void backend.focusMain()}
            className="inline-flex items-center gap-1 rounded-full bg-[var(--warning-tint)] px-2 py-0.5 text-[10px] font-medium text-[var(--warning)]"
          >
            <AlertTriangle className="h-2.5 w-2.5" />
            Lacuna
          </button>
        )}
      </div>

      <div className="flex items-center gap-1">
        {isPaused ? (
          <button
            type="button"
            aria-label="Retomar gravação"
            onClick={() => void backend.resumeRecording().catch(() => {})}
            className="rounded-full p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <Play className="h-3.5 w-3.5" />
          </button>
        ) : (
          <button
            type="button"
            aria-label="Pausar gravação"
            onClick={() => void backend.pauseRecording().catch(() => {})}
            className="rounded-full p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
          >
            <Pause className="h-3.5 w-3.5" />
          </button>
        )}
        <button
          type="button"
          aria-label="Encerrar gravação"
          onClick={() => void backend.stopRecording().catch(() => {})}
          className="rounded-full bg-[var(--action-primary)] p-1.5 text-[var(--action-primary-fg)] hover:bg-[var(--action-primary-hover)]"
        >
          <Square className="h-3 w-3" />
        </button>
        <button
          type="button"
          aria-label="Abrir janela principal"
          onClick={() => void backend.focusMain().catch(() => {})}
          className="rounded-full p-1.5 text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <Maximize2 className="h-3.5 w-3.5" />
        </button>
      </div>
    </div>
  );
}
