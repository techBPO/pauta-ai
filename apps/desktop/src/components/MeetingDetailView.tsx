import {
  AlertTriangle,
  Check,
  ChevronDown,
  ChevronUp,
  Copy,
  Eye,
  FileText,
  PanelRightClose,
  PanelRightOpen,
  Search,
  Share2,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type ActionItemStatus,
  extractErrorCode,
  extractErrorMessage,
  type MeetingAnswer,
  type MeetingDetailDto,
  type MeetingVisibility,
  type SummaryTemplate,
  type WorkspaceMember,
  type WorkspaceRole,
} from "../lib/backend.ts";
import {
  formatDurationMs,
  formatGapSummary,
  formatMeetingDate,
  formatStatusLabel,
  formatTranscriptForCopy,
} from "../lib/format.ts";
import { MeetingQuestionPanel } from "./MeetingQuestionPanel.tsx";
import { ShareDialog } from "./ShareDialog.tsx";
import { SummaryPanel } from "./SummaryPanel.tsx";
import { TranscriptFeed } from "./TranscriptFeed.tsx";
import { Button, ConfirmDialog, ToastBar } from "./ui/Primitives.tsx";

interface MeetingDetailViewProps {
  detail: MeetingDetailDto;
  codexConnected: boolean;
  templates: SummaryTemplate[];
  currentUserId?: string | null;
  activeWorkspaceRole?: WorkspaceRole | null;
  onLoadWorkspaceMembers?: () => Promise<WorkspaceMember[]>;
  onUpdateSharing?: (
    meetingId: string,
    visibility: MeetingVisibility,
    sharedWithUserIds: string[],
  ) => Promise<void>;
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
  /** Escopo (conta + workspace + geração) quando a reunião aceita perguntas; `null` oculta. */
  questionScopeKey?: string | null;
  onAskQuestion?: (meetingId: string, question: string) => Promise<MeetingAnswer>;
  onRevalidateCitation?: (meetingId: string, segmentId: string) => Promise<void>;
  /** Trecho a destacar ao abrir a partir da busca, já autorizado no servidor (Spec 006). */
  focusSegment?: { segmentId: string; nonce: number } | null;
}

export function MeetingDetailView({
  detail,
  codexConnected,
  templates,
  currentUserId = null,
  activeWorkspaceRole = null,
  onLoadWorkspaceMembers,
  onUpdateSharing,
  onRename,
  onDelete,
  onSaveNotes,
  onOpenSettings,
  onGenerateSummary,
  onSaveCustomTemplate,
  onUpdateActionItem,
  onUpdateDecisionStatus,
  questionScopeKey = null,
  onAskQuestion,
  onRevalidateCitation,
  focusSegment = null,
}: MeetingDetailViewProps) {
  const { meeting, segments, gaps, notes: initialNotes, latestSummary } = detail;
  const isReadOnly = Boolean(meeting.remoteReadonly);
  const canShare =
    !isReadOnly &&
    Boolean(meeting.syncedAt) &&
    Boolean(currentUserId) &&
    meeting.ownerId === currentUserId &&
    Boolean(onUpdateSharing) &&
    activeWorkspaceRole !== null &&
    activeWorkspaceRole !== "viewer";
  const [title, setTitle] = useState(meeting.title);
  const [notes, setNotes] = useState(initialNotes);
  const [notesSaved, setNotesSaved] = useState(false);
  // Recolhido por padrão para não comer o topo da tela com micro-lacunas (INV-03 continua 100% visível).
  const [gapsOpen, setGapsOpen] = useState(false);
  const [transcriptOpen, setTranscriptOpen] = useState(true);
  const [transcriptSearch, setTranscriptSearch] = useState("");
  const [copied, setCopied] = useState(false);
  const [actionError, setActionError] = useState<string | null>(null);
  const [summaryErrorCode, setSummaryErrorCode] = useState<string | null>(null);
  const [summaryErrorMessage, setSummaryErrorMessage] = useState<string | null>(null);
  const [generatingSummary, setGeneratingSummary] = useState(false);
  const [highlightedSegmentIds, setHighlightedSegmentIds] = useState<string[]>([]);
  const [scrollToSegmentId, setScrollToSegmentId] = useState<string | null>(null);
  const [highlightNonce, setHighlightNonce] = useState(0);
  const [confirmDeleteOpen, setConfirmDeleteOpen] = useState(false);
  const [shareOpen, setShareOpen] = useState(false);
  const [workspaceMembers, setWorkspaceMembers] = useState<WorkspaceMember[]>([]);
  const [loadingMembers, setLoadingMembers] = useState(false);
  const [busy, setBusy] = useState(false);

  const notesRef = useRef(initialNotes);
  const lastSavedNotesRef = useRef(initialNotes);
  const notesDebounceRef = useRef<number | null>(null);
  const notesSavedTimerRef = useRef<number | null>(null);
  const copyTimerRef = useRef<number | null>(null);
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
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    setTitle(meeting.title);
  }, [meeting.title]);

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
    setTranscriptOpen(true);
    setTranscriptSearch("");
    setHighlightedSegmentIds(segmentIds);
    setScrollToSegmentId(segmentIds[0] ?? null);
    setHighlightNonce((n) => n + 1);
  };

  // Abertura pela busca: destaca o trecho só se ele existe neste detalhe autorizado.
  const focusSegmentId = focusSegment?.segmentId ?? null;
  const focusNonce = focusSegment?.nonce ?? 0;
  // biome-ignore lint/correctness/useExhaustiveDependencies: reage a cada novo pedido de foco.
  useEffect(() => {
    if (focusSegmentId && segments.some((s) => s.id === focusSegmentId)) {
      handleSelectEvidence([focusSegmentId]);
    }
  }, [focusSegmentId, focusNonce]);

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
      if (copyTimerRef.current !== null) {
        window.clearTimeout(copyTimerRef.current);
      }
      copyTimerRef.current = window.setTimeout(() => {
        copyTimerRef.current = null;
        if (mountedRef.current) setCopied(false);
      }, 2200);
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

  const handleOpenShare = async () => {
    setShareOpen(true);
    if (!onLoadWorkspaceMembers) return;
    setLoadingMembers(true);
    try {
      const list = await onLoadWorkspaceMembers();
      if (mountedRef.current) setWorkspaceMembers(list);
    } catch (err) {
      if (mountedRef.current) setActionError(extractErrorMessage(err));
    } finally {
      if (mountedRef.current) setLoadingMembers(false);
    }
  };

  const visibilityLabel =
    meeting.visibility === "workspace"
      ? "Workspace"
      : meeting.visibility === "shared"
        ? "Compartilhada"
        : "Privada";

  const statusPillClass =
    meeting.status === "ready"
      ? "bg-[var(--success-tint)] text-[var(--success)]"
      : meeting.status === "failed"
        ? "bg-[var(--danger-tint)] text-[var(--danger)]"
        : "bg-[var(--bg-subtle)] text-[var(--text-secondary)]";

  return (
    <div className="animate-surface-in relative flex flex-1 flex-col overflow-hidden">
      {/* Cabeçalho compacto e limpo */}
      <header className="shrink-0 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6 py-4">
        <div className="flex flex-wrap items-start justify-between gap-4">
          <div className="min-w-0 flex-1">
            {isReadOnly ? (
              <h1 className="truncate text-[21px] font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
                {meeting.title.trim() || "Reunião sem título"}
              </h1>
            ) : (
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
                className="w-full max-w-[640px] rounded-[8px] bg-transparent px-1 -ml-1 text-[21px] font-semibold tracking-[-0.025em] text-[var(--text-primary)] transition-colors hover:bg-[var(--bg-subtle)]/60 focus:bg-[var(--bg-surface)] focus:px-2 focus:outline-2 focus:outline-[var(--border-focus)]"
              />
            )}
            <div className="mt-1.5 flex flex-wrap items-center gap-x-2 gap-y-1.5 text-xs text-[var(--text-muted)]">
              <span
                className={`rounded-full px-2 py-0.5 text-[11px] font-medium ${statusPillClass}`}
              >
                {formatStatusLabel(meeting.status, meeting.interrupted)}
              </span>
              {isReadOnly && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  <Eye className="h-3 w-3" />
                  Somente leitura
                </span>
              )}
              {!isReadOnly && meeting.syncedAt && (
                <span className="rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
                  {visibilityLabel}
                </span>
              )}
              <span>{formatMeetingDate(meeting.startedAt)}</span>
              <span>·</span>
              <span className="font-mono-tabular">{formatDurationMs(meeting.durationMs)}</span>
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
              {gaps.length > 0 && (
                <button
                  type="button"
                  aria-expanded={gapsOpen}
                  onClick={() => setGapsOpen((prev) => !prev)}
                  className="inline-flex cursor-pointer items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--warning-tint)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--warning)] transition-opacity hover:opacity-85"
                >
                  <AlertTriangle className="h-3 w-3" />
                  <span>
                    {gaps.length} {gaps.length === 1 ? "lacuna registrada" : "lacunas registradas"}{" "}
                    (INV-03)
                  </span>
                  {gapsOpen ? (
                    <ChevronUp className="h-3 w-3" />
                  ) : (
                    <ChevronDown className="h-3 w-3" />
                  )}
                </button>
              )}
            </div>
          </div>

          <div className="flex shrink-0 items-center gap-2">
            <Button
              variant="secondary"
              size="sm"
              aria-pressed={transcriptOpen}
              onClick={() => setTranscriptOpen((prev) => !prev)}
            >
              {transcriptOpen ? (
                <PanelRightClose className="h-3.5 w-3.5" />
              ) : (
                <PanelRightOpen className="h-3.5 w-3.5" />
              )}
              Transcrição
              <span className="font-mono-tabular rounded-full bg-[var(--bg-subtle)] px-1.5 py-0.2 text-[10px] text-[var(--text-secondary)]">
                {segments.length}
              </span>
            </Button>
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
            {canShare && (
              <Button variant="secondary" size="sm" onClick={() => void handleOpenShare()}>
                <Share2 className="h-3.5 w-3.5" />
                Compartilhar
              </Button>
            )}
            {!isReadOnly && (
              <Button variant="ghost" size="sm" onClick={() => setConfirmDeleteOpen(true)}>
                <Trash2 className="h-3.5 w-3.5" />
                Excluir
              </Button>
            )}
          </div>
        </div>

        {meeting.syncConflict && (
          <div
            role="status"
            className="mt-3 rounded-[8px] border border-[var(--warning)] bg-[var(--warning-tint)] px-3 py-2 text-xs text-[var(--warning)]"
          >
            Conflito de sincronização: {meeting.syncConflict}
          </div>
        )}

        {actionError && (
          <div
            role="alert"
            className="animate-surface-in mt-3 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
          >
            {actionError}
          </div>
        )}

        {/* Gaveta recolhível de lacunas INV-03 */}
        {gaps.length > 0 && (
          <div className="collapsible-grid" data-open={gapsOpen ? "true" : "false"}>
            <div>
              {gapsOpen && (
                <ul className="mt-3 max-h-36 space-y-1 overflow-y-auto rounded-[10px] border border-[var(--border-subtle)] bg-[var(--warning-tint)]/75 px-3.5 py-2.5 text-xs text-[var(--warning)]">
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
          </div>
        )}
      </header>

      {/* Workspace 2 colunas estilo Granola / Notion AI: documento à esquerda + transcrição à direita */}
      <div className="flex min-h-0 flex-1 overflow-hidden">
        {/* Coluna principal (rolável): Resumo estruturado + Anotações manuais */}
        <div className="min-w-0 flex-1 overflow-y-auto px-6 py-6">
          <div className="mx-auto max-w-[700px] space-y-6">
            {questionScopeKey !== null && onAskQuestion && (
              <MeetingQuestionPanel
                meetingId={meeting.id}
                scopeKey={questionScopeKey}
                codexConnected={codexConnected}
                segmentIds={segments.map((s) => s.id)}
                onAsk={onAskQuestion}
                onRevalidateCitation={onRevalidateCitation}
                onSelectCitation={handleSelectEvidence}
                onOpenSettings={onOpenSettings}
              />
            )}
            {isReadOnly ? (
              <section className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-xs)]">
                <h2 className="text-[13px] font-semibold text-[var(--text-primary)]">
                  Resumo compartilhado
                </h2>
                {latestSummary ? (
                  <div className="mt-3 space-y-4 text-[13.5px] leading-relaxed text-[var(--text-primary)]">
                    <p className="whitespace-pre-wrap">{latestSummary.summary}</p>
                    {latestSummary.decisions.length > 0 && (
                      <div>
                        <h3 className="text-xs font-semibold text-[var(--text-secondary)]">
                          Decisões
                        </h3>
                        <ul className="mt-1.5 space-y-1.5">
                          {latestSummary.decisions.map((d) => (
                            <li
                              key={d.id}
                              className="rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs"
                            >
                              {d.text}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                    {latestSummary.actionItems.length > 0 && (
                      <div>
                        <h3 className="text-xs font-semibold text-[var(--text-secondary)]">
                          Tarefas
                        </h3>
                        <ul className="mt-1.5 space-y-1.5">
                          {latestSummary.actionItems.map((a) => (
                            <li
                              key={a.id}
                              className="rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-3 py-2 text-xs"
                            >
                              <div className="font-medium">{a.title}</div>
                              {(a.assignee || a.dueDate) && (
                                <div className="mt-0.5 text-[11px] text-[var(--text-muted)]">
                                  {[a.assignee, a.dueDate].filter(Boolean).join(" · ")}
                                </div>
                              )}
                            </li>
                          ))}
                        </ul>
                      </div>
                    )}
                  </div>
                ) : (
                  <p className="mt-2 text-xs text-[var(--text-muted)]">
                    Nenhum resumo sincronizado para esta reunião.
                  </p>
                )}
              </section>
            ) : (
              <SummaryPanel
                meetingStatus={meeting.status}
                failedStage={meeting.failedStage}
                segments={segments}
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
                onUpdateDecisionStatus={(id, status) =>
                  onUpdateDecisionStatus(meeting.id, id, status)
                }
                onSelectEvidence={handleSelectEvidence}
              />
            )}

            {/* Bloco de anotações manuais estilo caderno */}
            <section className="rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-5 shadow-[var(--shadow-xs)]">
              <div className="flex items-center justify-between gap-2">
                <label
                  htmlFor="detail-meeting-notes"
                  className="inline-flex items-center gap-2 text-[13px] font-semibold text-[var(--text-primary)]"
                >
                  <FileText className="h-3.5 w-3.5 text-[var(--text-muted)]" />
                  Anotações manuais
                </label>
                {isReadOnly ? (
                  <span className="text-[11px] text-[var(--text-muted)]">Somente leitura</span>
                ) : notesSaved ? (
                  <span className="animate-surface-in inline-flex items-center gap-1 rounded-full bg-[var(--success-tint)] px-2 py-0.5 text-[11px] font-medium text-[var(--success)]">
                    <Check className="h-3 w-3" />
                    Salvo localmente
                  </span>
                ) : (
                  <span className="text-[11px] text-[var(--text-muted)]">
                    Salvo automaticamente no SQLite
                  </span>
                )}
              </div>
              {isReadOnly ? (
                <p className="mt-3 whitespace-pre-wrap rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3 text-[13.5px] leading-relaxed text-[var(--text-primary)]">
                  {notes.trim() || "Sem anotações manuais."}
                </p>
              ) : (
                <textarea
                  id="detail-meeting-notes"
                  rows={4}
                  value={notes}
                  onChange={(e) => handleNotesChange(e.target.value)}
                  onBlur={() => {
                    void handleNotesBlur();
                  }}
                  placeholder="Anote contexto extra, objeções ou decisões que não apareceram no áudio…"
                  className="mt-3 w-full resize-y rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)]/60 p-3 text-[13.5px] leading-relaxed text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--bg-surface)] focus:outline-none"
                />
              )}
            </section>
          </div>
        </div>

        {/* Coluna lateral de Transcrição (rolagem independente + busca rápida) */}
        {transcriptOpen && (
          <aside
            aria-label="Transcrição da reunião"
            className="animate-surface-in flex w-[41%] min-w-[320px] max-w-[460px] shrink-0 flex-col border-l border-[var(--border-subtle)] bg-[var(--bg-surface)]/55"
          >
            <div className="shrink-0 border-b border-[var(--border-subtle)] px-4 py-3">
              <div className="flex items-center justify-between gap-2">
                <span className="text-xs font-semibold text-[var(--text-primary)]">
                  Transcrição
                </span>
                <span className="font-mono-tabular text-[11px] text-[var(--text-muted)]">
                  {segments.length} {segments.length === 1 ? "trecho" : "trechos"}
                </span>
              </div>
              {segments.length > 0 && (
                <div className="relative mt-2">
                  <Search className="pointer-events-none absolute top-1/2 left-2.5 h-3.5 w-3.5 -translate-y-1/2 text-[var(--text-muted)]" />
                  <input
                    type="text"
                    aria-label="Buscar na transcrição"
                    value={transcriptSearch}
                    onChange={(e) => setTranscriptSearch(e.target.value)}
                    placeholder="Buscar na transcrição…"
                    className="h-8 w-full rounded-[8px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] pr-7 pl-8 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)] transition-colors focus:border-[var(--border-strong)] focus:bg-[var(--bg-surface)] focus:outline-none"
                  />
                  {transcriptSearch && (
                    <button
                      type="button"
                      aria-label="Limpar busca na transcrição"
                      onClick={() => setTranscriptSearch("")}
                      className="absolute top-1/2 right-2 -translate-y-1/2 rounded p-0.5 text-[var(--text-muted)] hover:text-[var(--text-primary)]"
                    >
                      <X className="h-3 w-3" />
                    </button>
                  )}
                </div>
              )}
            </div>

            <TranscriptFeed
              segments={segments}
              gaps={gaps}
              compact
              searchQuery={transcriptSearch}
              highlightedSegmentIds={highlightedSegmentIds}
              scrollToSegmentId={scrollToSegmentId}
              highlightNonce={highlightNonce}
              emptyMessage="Nenhuma fala foi detectada nesta reunião."
            />
          </aside>
        )}
      </div>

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

      {canShare && onUpdateSharing && (
        <ShareDialog
          open={shareOpen}
          meetingTitle={meeting.title}
          currentVisibility={meeting.visibility ?? "private"}
          currentUserId={currentUserId}
          members={workspaceMembers}
          loadingMembers={loadingMembers}
          onSave={(visibility, sharedWithUserIds) =>
            onUpdateSharing(meeting.id, visibility, sharedWithUserIds)
          }
          onClose={() => setShareOpen(false)}
        />
      )}
    </div>
  );
}
