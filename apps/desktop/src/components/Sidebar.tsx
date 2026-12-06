import { AlertTriangle, Check, Plus, Settings } from "lucide-react";
import type { MeetingDto, ModelInfo } from "../lib/backend.ts";
import { formatDurationMs, formatMeetingDate, formatStatusLabel } from "../lib/format.ts";
import { Button, PautaLogo } from "./ui/Primitives.tsx";

interface SidebarProps {
  meetings: MeetingDto[];
  selectedMeetingId: string | null;
  activeMeetingId: string | null;
  isRecording: boolean;
  model: ModelInfo;
  onNewMeeting: () => void;
  onSelectMeeting: (id: string) => void;
  onOpenSettings: () => void;
}

export function Sidebar({
  meetings,
  selectedMeetingId,
  activeMeetingId,
  isRecording,
  model,
  onNewMeeting,
  onSelectMeeting,
  onOpenSettings,
}: SidebarProps) {
  return (
    <aside className="flex h-full w-[260px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between px-4 pt-4 pb-3">
        <div className="flex items-center gap-2 text-[var(--text-primary)]">
          <PautaLogo recording={isRecording} size={20} />
          <span className="text-[15px] font-semibold tracking-[-0.03em]">pauta</span>
        </div>
        <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
          {meetings.length}
        </span>
      </div>

      <div className="px-3 pb-3">
        <Button variant="primary" className="w-full" onClick={onNewMeeting}>
          <Plus className="h-4 w-4" />
          Nova reunião
        </Button>
      </div>

      <div className="flex-1 overflow-y-auto px-2 pb-3">
        <div className="px-2 pb-1.5 text-[11px] font-medium tracking-[0.04em] text-[var(--text-muted)] uppercase">
          Reuniões
        </div>
        {meetings.length === 0 ? (
          <p className="px-2 py-3 text-xs text-[var(--text-muted)]">Nenhuma reunião salva ainda.</p>
        ) : (
          <ul className="space-y-1">
            {meetings.map((meeting) => {
              const selected = meeting.id === selectedMeetingId;
              const isLive = meeting.id === activeMeetingId;
              const label = formatStatusLabel(meeting.status, meeting.interrupted);
              return (
                <li key={meeting.id}>
                  <button
                    type="button"
                    onClick={() => onSelectMeeting(meeting.id)}
                    className={`w-full rounded-[10px] px-2.5 py-2 text-left transition-colors ${
                      selected
                        ? "bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                        : "text-[var(--text-primary)] hover:bg-[var(--bg-canvas)]"
                    }`}
                  >
                    <div className="flex items-center justify-between gap-2">
                      <span className="truncate text-[13px] font-medium">
                        {meeting.title.trim() || "Reunião sem título"}
                      </span>
                      {isLive && (
                        <span className="h-2 w-2 shrink-0 rounded-full bg-[var(--danger)] animate-rec-pulse" />
                      )}
                    </div>
                    <div className="mt-1 flex items-center justify-between gap-2 text-[11px] text-[var(--text-muted)]">
                      <span className="truncate">{formatMeetingDate(meeting.startedAt)}</span>
                      <span className="font-mono-tabular shrink-0">
                        {formatDurationMs(meeting.durationMs)}
                      </span>
                    </div>
                    <div className="mt-1 flex items-center gap-1.5">
                      <span
                        className={`rounded-[4px] px-1.5 py-0.5 text-[10px] font-medium ${
                          meeting.status === "recording"
                            ? "bg-[var(--danger-tint)] text-[var(--danger)]"
                            : meeting.status === "paused"
                              ? "bg-[var(--warning-tint)] text-[var(--warning)]"
                              : meeting.status === "failed"
                                ? "bg-[var(--danger-tint)] text-[var(--danger)]"
                                : "bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {label}
                      </span>
                      {meeting.gapCount > 0 && (
                        <span className="inline-flex items-center gap-1 rounded-[4px] bg-[var(--warning-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                          <AlertTriangle className="h-2.5 w-2.5" />
                          {meeting.gapCount}
                        </span>
                      )}
                    </div>
                  </button>
                </li>
              );
            })}
          </ul>
        )}
      </div>

      <div className="border-t border-[var(--border-subtle)] px-3 py-2.5">
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex w-full items-center justify-between rounded-[6px] px-2 py-1.5 text-xs text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <span className="inline-flex items-center gap-2 font-medium">
            <Settings className="h-3.5 w-3.5" />
            Ajustes
          </span>
          <span className="inline-flex items-center gap-1 text-[11px] text-[var(--text-muted)]">
            Modelo {model.name} · Offline
            {model.status === "ready" && <Check className="h-3 w-3 text-[var(--success)]" />}
          </span>
        </button>
      </div>
    </aside>
  );
}
