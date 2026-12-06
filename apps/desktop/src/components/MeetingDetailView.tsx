import { AlertTriangle, Check, ChevronDown, ChevronUp, Copy, Trash2 } from "lucide-react";
import { useEffect, useState } from "react";
import { extractErrorMessage, type MeetingDetailDto } from "../lib/backend.ts";
import {
  formatDurationMs,
  formatGapSummary,
  formatMeetingDate,
  formatStatusLabel,
  formatTranscriptForCopy,
} from "../lib/format.ts";
import { TranscriptFeed } from "./TranscriptFeed.tsx";
import { Button, ConfirmDialog, ToastBar } from "./ui/Primitives.tsx";

interface MeetingDetailViewProps {
  detail: MeetingDetailDto;
  onRename: (id: string, title: string) => Promise<void>;
  onDelete: (id: string) => Promise<void>;
}

export function MeetingDetailView({ detail, onRename, onDelete }: MeetingDetailViewProps) {
  const { meeting, segments, gaps } = detail;
  const [title, setTitle] = useState(meeting.title);
  const [gapsOpen, setGapsOpen] = useState(gaps.length > 0);
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    setTitle(meeting.title);
    setGapsOpen(gaps.length > 0);
    setCopied(false);
    setActionError(null);
  }, [gaps.length, meeting.title]);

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

      <TranscriptFeed
        segments={segments}
        gaps={gaps}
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
