import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type ActionItemStatus,
  extractErrorCode,
  extractErrorMessage,
  type MeetingDetailDto,
  type SummaryTemplate,
} from "../lib/backend.ts";
import {
  formatDurationMs,
  formatGapSummary,
  formatMeetingDate,
  formatStatusLabel,
  formatTranscriptForCopy,
} from "../lib/format.ts";
import { SummaryPanel } from "./SummaryPanel.tsx";
import { TranscriptFeed } from "./TranscriptFeed.tsx";
import { Button, ConfirmDialog, ToastBar } from "./ui/Primitives.tsx";

interface MeetingDetailViewProps {
  detail: MeetingDetailDto;
  codexConnected: boolean;
  templates: SummaryTemplate[];
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
  onSaveNotes: (meetingId: string, content: string) => Promise<void>;
  onOpenSettings: () => void;
  onGenerateSummary: (meetingId: string, templateId: string) => Promise<void>;
  onSaveCustomTemplate: (
    id: string | null,
    name: string,
    instructions: string,
  ) => Promise<SummaryTemplate>;
  onUpdateActionItem: (
    meetingId: string,
    id: string,
    title: string,
    assignee: string | null,
    dueDate: string | null,
    status: ActionItemStatus,
  ) => Promise<void>;
  onUpdateDecisionStatus: (
    meetingId: string,
    id: string,
    status: ActionItemStatus,
  ) => Promise<void>;
}

export function MeetingDetailView({
  detail,
  codexConnected,
  templates,
  onRename,
  onDelete,
  onSaveNotes,
  onOpenSettings,
  onGenerateSummary,
  onSaveCustomTemplate,
  onUpdateActionItem,
  onUpdateDecisionStatus,
}: MeetingDetailViewProps) {
  const { meeting, segments, gaps, notes: initialNotes, latestSummary } = detail;
  const [title, setTitle] = useState(meeting.title);
  const [notes, setNotes] = useState(initialNotes);
  const [notesSaved, setNotesSaved] = useState(false);
  const [gapsOpen, setGapsOpen] = useState(gaps.length > 0);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [summaryErrorCode, setSummaryErrorCode] = useState<string | null>(null);
  const [summaryErrorMessage, setSummaryErrorMessage] = useState<string | null>(null);
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [highlightedSegmentIds, setHighlightedSegmentIds] = useState<string[]>([]);
  const [scrollToSegmentId, setScrollToSegmentId] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  const notesRef = useRef(initialNotes);
  const lastSavedNotesRef = useRef(initialNotes);
  const notesDebounceRef = useRef<number | null>(null);
  const notesSavedTimerRef = useRef<number | null>(null);
  const mountedRef = useRef(true);

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      if (notesDebounceRef.current !== null) {
        window.clearTimeout(notesDebounceRef.current);
      }
      if (notesSavedTimerRef.current !== null) {
        window.clearTimeout(notesSavedTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setTitle(meeting.title);
    setGapsOpen(gaps.length > 0);
  }, [gaps.length, meeting.title]);

  const persistNotes = async (content: string) => {
    if (notesDebounceRef.current !== null) {
      window.clearTimeout(notesDebounceRef.current);
      notesDebounceRef.current = null;
    }
    if (content === lastSavedNotesRef.current) return;
    setActionError(null);
    try {
      await onSaveNotes(meeting.id, content);
      lastSavedNotesRef.current = content;
      if (!mountedRef.current) return;
      setNotesSaved(true);
      if (notesSavedTimerRef.current !== null) {
        window.clearTimeout(notesSavedTimerRef.current);
      }
      notesSavedTimerRef.current = window.setTimeout(() => {
        notesSavedTimerRef.current = null;
        if (mountedRef.current) setNotesSaved(false);
      }, 1800);
    } catch (err) {
      if (mountedRef.current) setActionError(extractErrorMessage(err));
    }
  };

  const handleNotesChange = (value: string) => {
    notesRef.current = value;
    setNotes(value);
    if (notesDebounceRef.current !== null) {
      window.clearTimeout(notesDebounceRef.current);
    }
    notesDebounceRef.current = window.setTimeout(() => {
      notesDebounceRef.current = null;
      void persistNotes(value);
    }, 600);
  };

  const handleNotesBlur = async () => {
    await persistNotes(notesRef.current);
  };

  const handleGenerate = async (templateId: string) => {
    setGeneratingSummary(true);
    setSummaryErrorCode(null);
    setSummaryErrorMessage(null);
    try {
      if (notesRef.current !== lastSavedNotesRef.current) {
        await persistNotes(notesRef.current);
      }
      await onGenerateSummary(meeting.id, templateId);
    } catch (err) {
      if (mountedRef.current) {
        setSummaryErrorCode(extractErrorCode(err));
        setSummaryErrorMessage(extractErrorMessage(err));
      }
    } finally {
      if (mountedRef.current) setGeneratingSummary(false);
    }
  };

  const handleSelectEvidence = (segmentIds: string[]) => {
    setHighlightedSegmentIds(segmentIds);
    setScrollToSegmentId(segmentIds[0] ?? null);
  };

  const handleTitleBlur = async () => {
    const trimmed = title.trim() || "Reunião sem título";
    if (trimmed === meeting.title) {
      setTitle(meeting.title);
      return;
    }
    setActionError(null);
    try {
      await onRename(meeting.id, trimmed);
    } catch (err) {
      setTitle(meeting.title);
      setActionError(extractErrorMessage(err));
    }
  };

  const handleCopy = async () => {
    setActionError(null);
    const text = formatTranscriptForCopy(segments);
    if (!navigator.clipboard?.writeText) {
      setActionError("A área de transferência não está disponível neste ambiente.");
      return;
    }
    try {
      await navigator.clipboard.writeText(text);
      setCopied(true);
      window.setTimeout(() => setCopied(false), 2200);
    } catch (err) {
      setCopied(false);
      setActionError(extractErrorMessage(err));
    }
  };

  const handleConfirmDelete = async () => {
    setBusy(true);
    setActionError(null);
    try {
      await onDelete(meeting.id);
      setConfirmDeleteOpen(false);
    } catch (err) {
      setConfirmDeleteOpen(false);
      setActionError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  return (
    <div className="relative flex flex-1 flex-col overflow-hidden">
      <header className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-5">
        <div className="mx-auto max-w-[680px]">
          <div className="flex items-start justify-between gap-4">
            <div className="min-w-0 flex-1">
              <input
                aria-label="Título da reunião"
                type="text"
                value={title}
                onChange={(e) => setTitle(e.target.value)}
                onBlur={() => {
                  void handleTitleBlur();
                }}
                onKeyDown={(e) => {
                  if (e.key === "Enter") {
                    e.currentTarget.blur();
                  }
                }}
                className="w-full rounded-[6px] bg-transparent text-xl font-semibold tracking-[-0.02em] text-[var(--text-primary)] focus:bg-[var(--bg-surface)] focus:px-2 focus:outline-2 focus:outline-[var(--border-strong)]"
              />
              <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1 text-xs text-[var(--text-muted)]">
                <span>{formatMeetingDate(meeting.startedAt)}</span>
                <span>·</span>
                <span className="font-mono-tabular">{formatDurationMs(meeting.durationMs)}</span>
                <span>·</span>
                <span>{formatStatusLabel(meeting.status, meeting.interrupted)}</span>
                <span>·</span>
                <span>
                  {meeting.sttProvider === "deepgram" ? "Deepgram Nova-3" : "Whisper local"}
                </span>
                {meeting.sttProvider === "deepgram" && (
                  <>
                    <span>·</span>
                    <span className="font-mono-tabular">
                      Duração faturável: {formatDurationMs(meeting.billableDurationMs ?? 0)}
                    </span>
                  </>
                )}
                {meeting.status === "transcribed" && meeting.sttProvider !== "deepgram" && (
                  <>
                    <span>·</span>
                    <span>Áudio temporário descartado</span>
                  </>
                )}
              </div>
            </div>

            <div className="flex shrink-0 items-center gap-2">
              <Button variant="secondary" size="sm" onClick={() => void handleCopy()}>
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-[var(--success)]" />
                    Copiado
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    Copiar transcrição
                  </>
                )}
              </Button>
              <Button variant="ghost" size="sm" onClick={() => setConfirmDeleteOpen(true)}>
                <Trash2 className="h-3.5 w-3.5" />
                Excluir
              </Button>
            </div>
          </div>

          {actionError && (
            <div
              role="alert"
              className="mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
            >
              {actionError}
            </div>
          )}

          {gaps.length > 0 && (
            <div className="mt-4 rounded-[10px] border border-[var(--border-strong)] bg-[var(--warning-tint)] px-3.5 py-2.5 text-xs text-[var(--warning)]">
              <button
                type="button"
                onClick={() => setGapsOpen((prev) => !prev)}
                className="flex w-full items-center justify-between gap-2 font-medium"
              >
                <span className="inline-flex items-center gap-2">
                  <AlertTriangle className="h-3.5 w-3.5" />
                  {gaps.length} {gaps.length === 1 ? "lacuna registrada" : "lacunas registradas"}{" "}
                  (INV-03)
                </span>
                {gapsOpen ? (
                  <ChevronUp className="h-3.5 w-3.5" />
                ) : (
                  <ChevronDown className="h-3.5 w-3.5" />
                )}
              </button>
              {gapsOpen && (
                <ul className="mt-2 space-y-1 border-t border-[var(--border-subtle)] pt-2">
                  {gaps.map((gap) => (
                    <li key={gap.id} className="flex items-center gap-2">
                      <span className="font-mono-tabular font-medium">
                        {formatDurationMs(gap.startMs)}
                      </span>
                      <span>{formatGapSummary(gap)}</span>
                    </li>
                  ))}
                </ul>
              )}
            </div>
          )}
        </div>
      </header>

      <div className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-4">
        <div className="mx-auto max-w-[680px] space-y-4">
          <div>
            <div className="flex items-center justify-between">
              <label
                htmlFor="detail-meeting-notes"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
                Anotações manuais
              </label>
              {notesSaved && (
                <span className="text-[11px] font-medium text-[var(--success)]">
                  Salvo localmente
                </span>
              )}
            </div>
            <textarea
              id="detail-meeting-notes"
              rows={2}
              value={notes}
              onChange={(e) => handleNotesChange(e.target.value)}
              onBlur={() => {
                void handleNotesBlur();
              }}
              placeholder="Adicione contexto extra ou decisões que não apareceram no áudio…"
              className="mt-1.5 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] p-2.5 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
          </div>

          <SummaryPanel
            meetingStatus={meeting.status}
            failedStage={meeting.failedStage}
            hasSegments={segments.length > 0}
            codexConnected={codexConnected}
            templates={templates}
            summary={latestSummary}
            generating={generatingSummary}
            errorCode={summaryErrorCode}
            errorMessage={summaryErrorMessage}
            onOpenSettings={onOpenSettings}
            onGenerate={handleGenerate}
            onSaveCustomTemplate={onSaveCustomTemplate}
            onUpdateActionItem={(id, itemTitle, assignee, dueDate, status) =>
              onUpdateActionItem(meeting.id, id, itemTitle, assignee, dueDate, status)
            }
            onUpdateDecisionStatus={(id, status) => onUpdateDecisionStatus(meeting.id, id, status)}
            onSelectEvidence={handleSelectEvidence}
          />
        </div>
      </div>

      <TranscriptFeed
        segments={segments}
        gaps={gaps}
        highlightedSegmentIds={highlightedSegmentIds}
        scrollToSegmentId={scrollToSegmentId}
        emptyMessage="Nenhuma fala foi detectada nesta reunião."
      />

      {copied && (
        <ToastBar>
          <Check className="h-3.5 w-3.5" />
          Transcrição copiada para a área de transferência
        </ToastBar>
      )}

      <ConfirmDialog
        open={confirmDeleteOpen}
        title="Excluir reunião permanentemente?"
        description="A reunião, todos os segmentos da transcrição e os registros de lacuna serão removidos do SQLite local. Esta ação não pode ser desfeita."
        confirmLabel="Confirmar exclusão"
        onConfirm={() => {
          void handleConfirmDelete();
        }}
        onCancel={() => setConfirmDeleteOpen(false)}
        busy={busy}
      />
    </div>
  );
}
