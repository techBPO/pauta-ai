import type { SttProvider } from "@pauta/shared";
import {
  AlertTriangle,
  Building2,
  Check,
  Eye,
  Plus,
  Search,
  Settings,
  TextSearch,
  Workflow,
  X,
} from "lucide-react";
import { useEffect, useMemo, useState } from "react";
import type { MeetingDto, ModelInfo } from "../lib/backend.ts";
import { formatDurationMs, formatMeetingDate, formatStatusLabel } from "../lib/format.ts";
import { Button, PautaLogo } from "./ui/Primitives.tsx";

interface SidebarProps {
  meetings: MeetingDto[];
  selectedMeetingId: string | null;
  activeMeetingId: string | null;
  isRecording: boolean;
  model: ModelInfo;
  sttProvider: SttProvider;
  codexConnected: boolean;
  activeWorkspaceName?: string | null;
  /** Busca global no workspace ativo (Spec 006); ausente sem conta Pauta e workspace. */
  onOpenSearch?: () => void;
  searchActive?: boolean;
  onOpenAutomations?: () => void;
  automationsActive?: boolean;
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
  sttProvider,
  codexConnected,
  activeWorkspaceName = null,
  onOpenSearch,
  searchActive = false,
  onOpenAutomations,
  automationsActive = false,
  onNewMeeting,
  onSelectMeeting,
  onOpenSettings,
}: SidebarProps) {
  const [query, setQuery] = useState("");
  const showFilter = meetings.length > 3;

  useEffect(() => {
    if (!showFilter && query !== "") {
      setQuery("");
    }
  }, [query, showFilter]);

  const normalizedQuery = showFilter ? query.trim().toLowerCase() : "";

  const filteredMeetings = useMemo(() => {
    if (!normalizedQuery) return meetings;
    return meetings.filter((m) =>
      (m.title.trim() || "Reunião sem título").toLowerCase().includes(normalizedQuery),
    );
  }, [meetings, normalizedQuery]);

  const ownMeetings = useMemo(
    () => filteredMeetings.filter((m) => !m.remoteReadonly),
    [filteredMeetings],
  );
  const sharedMeetings = useMemo(
    () => filteredMeetings.filter((m) => Boolean(m.remoteReadonly)),
    [filteredMeetings],
  );

  const sttSummary = sttProvider === "deepgram" ? "Nuvem" : `Whisper ${model.name}`;

  const renderMeetingItem = (meeting: MeetingDto) => {
    const selected = meeting.id === selectedMeetingId;
    const isLive = meeting.id === activeMeetingId;
    const label = formatStatusLabel(meeting.status, meeting.interrupted);
    return (
      <li key={meeting.id}>
        <button
          type="button"
          onClick={() => onSelectMeeting(meeting.id)}
          className={`relative w-full cursor-pointer rounded-[10px] px-2.5 py-2.5 text-left transition-[background-color,box-shadow] duration-150 ${
            selected
              ? "bg-[var(--bg-subtle)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]"
              : "text-[var(--text-primary)] hover:bg-[var(--bg-canvas)]"
          }`}
        >
          {selected && (
            <span
              aria-hidden="true"
              className="absolute inset-y-2 left-0 w-[3px] rounded-r-full bg-[var(--action-primary)]"
            />
          )}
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
          <div className="mt-1.5 flex flex-wrap items-center gap-1.5">
            <span
              className={`rounded-full px-2 py-0.5 text-[10px] font-medium ${
                meeting.status === "recording"
                  ? "bg-[var(--danger-tint)] text-[var(--danger)]"
                  : meeting.status === "paused"
                    ? "bg-[var(--warning-tint)] text-[var(--warning)]"
                    : meeting.status === "ready"
                      ? "bg-[var(--success-tint)] text-[var(--success)]"
                      : meeting.status === "failed"
                        ? "bg-[var(--danger-tint)] text-[var(--danger)]"
                        : "bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
              }`}
            >
              {label}
            </span>
            {meeting.remoteReadonly && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--text-secondary)]">
                <Eye className="h-2.5 w-2.5" />
                Somente leitura
              </span>
            )}
            {meeting.gapCount > 0 && (
              <span className="inline-flex items-center gap-1 rounded-full bg-[var(--warning-tint)] px-1.5 py-0.5 text-[10px] font-medium text-[var(--warning)]">
                <AlertTriangle className="h-2.5 w-2.5" />
                {meeting.gapCount}
              </span>
            )}
          </div>
        </button>
      </li>
    );
  };

  return (
    <aside className="flex h-full w-[264px] shrink-0 flex-col border-r border-[var(--border-subtle)] bg-[var(--bg-surface)]">
      <div className="flex items-center justify-between px-4 pt-4 pb-3">
        <div className="flex items-center gap-2 text-[var(--text-primary)]">
          <PautaLogo recording={isRecording} size={20} />
          <span className="text-[15px] font-semibold tracking-[-0.03em]">pauta</span>
        </div>
        <span className="font-mono-tabular rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-muted)]">
          {meetings.length}
        </span>
      </div>

      <div className="px-3 pb-3">
        <Button variant="primary" className="w-full" onClick={onNewMeeting}>
          <Plus className="h-4 w-4" />
          Nova reunião
        </Button>
        {onOpenSearch && (
          <button
            type="button"
            onClick={onOpenSearch}
            aria-current={searchActive ? "page" : undefined}
            className={`mt-1.5 flex w-full cursor-pointer items-center gap-2 rounded-[8px] px-2.5 py-2 text-xs font-medium transition-colors ${
              searchActive
                ? "bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                : "text-[var(--text-secondary)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
            }`}
          >
            <TextSearch className="h-3.5 w-3.5" />
            Buscar nas reuniões
          </button>
        )}
        {onOpenAutomations && (
          <Button
            variant="ghost"
            size="sm"
            onClick={onOpenAutomations}
            aria-current={automationsActive ? "page" : undefined}
            className="mt-1.5 w-full justify-start px-2.5 aria-[current=page]:bg-[var(--bg-subtle)]"
          >
            <Workflow className="h-3.5 w-3.5" aria-hidden="true" />
            Automações
          </Button>
        )}
      </div>

      {showFilter && (
        <div className="px-3 pb-2.5">
          <div className="relative">
            <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
            <input
              type="text"
              aria-label="Filtrar reuniões"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder="Filtrar reuniões…"
              className="h-8 w-full rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--bg-surface)] focus:outline-none"
            />
            {query && (
              <button
                type="button"
                aria-label="Limpar filtro de reuniões"
                onClick={() => setQuery("")}
                className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
              >
                <X className="h-3 w-3" />
              </button>
            )}
          </div>
        </div>
      )}

      <div className="flex-1 overflow-y-auto px-2 pb-3">
        <div className="px-2 pb-1.5 text-[11px] font-semibold tracking-[0.05em] text-[var(--text-muted)] uppercase">
          {sharedMeetings.length > 0 ? "Minhas reuniões" : "Reuniões"}
        </div>
        {meetings.length === 0 ? (
          <p className="px-2 py-3 text-xs text-[var(--text-muted)]">Nenhuma reunião salva ainda.</p>
        ) : filteredMeetings.length === 0 ? (
          <p className="px-2 py-3 text-xs text-[var(--text-muted)]">Nenhuma reunião encontrada.</p>
        ) : (
          <>
            {ownMeetings.length > 0 && (
              <ul className="space-y-1">{ownMeetings.map(renderMeetingItem)}</ul>
            )}
            {sharedMeetings.length > 0 && (
              <div className={ownMeetings.length > 0 ? "mt-4" : ""}>
                <div className="px-2 pb-1.5 text-[11px] font-semibold tracking-[0.05em] text-[var(--text-muted)] uppercase">
                  Compartilhadas comigo
                </div>
                <ul className="space-y-1">{sharedMeetings.map(renderMeetingItem)}</ul>
              </div>
            )}
          </>
        )}
      </div>

      <div className="border-t border-[var(--border-subtle)] px-3 py-2.5">
        {activeWorkspaceName && (
          <div className="mb-1.5 flex items-center gap-1.5 px-2.5 text-[11px] text-[var(--text-muted)]">
            <Building2 className="h-3 w-3 shrink-0" />
            <span className="truncate font-medium text-[var(--text-secondary)]">
              {activeWorkspaceName}
            </span>
          </div>
        )}
        <button
          type="button"
          onClick={onOpenSettings}
          className="flex w-full cursor-pointer items-center justify-between gap-2 rounded-[8px] px-2.5 py-2 text-xs text-[var(--text-secondary)] transition-colors hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
        >
          <span className="inline-flex items-center gap-2 font-medium">
            <Settings className="h-3.5 w-3.5" />
            Ajustes
          </span>
          <span className="inline-flex items-center gap-1.5 truncate text-[11px] text-[var(--text-muted)]">
            <span className="truncate">{sttSummary}</span>
            {sttProvider === "local_whisper" && model.status === "ready" && (
              <Check className="h-3 w-3 shrink-0 text-[var(--success)]" />
            )}
            {codexConnected && (
              <>
                <span>·</span>
                <span className="inline-flex items-center gap-1 text-[var(--success)]">
                  <span className="h-1.5 w-1.5 rounded-full bg-[var(--success)]" />
                  GPT
                </span>
              </>
            )}
          </span>
        </button>
      </div>
    </aside>
  );
}
