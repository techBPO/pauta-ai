import type { CaptureGap, SttProvider, TranscriptSegment } from "@pauta/shared";
import {
  AlertTriangle,
  Cloud,
  Cpu,
  Loader2,
  Mic,
  Pause,
  Play,
  RotateCcw,
  Square,
  Volume2,
  WifiOff,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import {
  type AudioDevice,
  extractErrorMessage,
  type MeetingDto,
  type TranscriptionMode,
} from "../lib/backend.ts";
import { dbfsToMeterPercent, formatDurationMs, formatGapSummary } from "../lib/format.ts";
import { TranscriptFeed } from "./TranscriptFeed.tsx";
import { Button } from "./ui/Primitives.tsx";

interface ActiveCaptureViewProps {
  meeting: MeetingDto | null;
  draftTitle: string;
  onDraftTitleChange: (value: string) => void;
  devices: AudioDevice[];
  selectedMicId: string;
  onSelectMic: (id: string) => void;
  mode: TranscriptionMode;
  onModeChange: (mode: TranscriptionMode) => void;
  sttProvider: SttProvider;
  hasDeepgramApiKey: boolean;
  elapsedMs: number;
  micLevelDbfs: number;
  systemLevelDbfs: number;
  segments: TranscriptSegment[];
  partials: TranscriptSegment[];
  gaps: CaptureGap[];
  reconnecting: boolean;
  errorMessage: string | null;
  busy: boolean;
  onStart: () => void;
  onPause: () => void;
  onResume: () => void;
  onStop: () => void;
  onRetry: () => void;
  onOpenSaved: () => void;
  notes: string;
  onNotesChange: (value: string) => void;
  onSaveNotes: (value: string) => Promise<void>;
}

export function ActiveCaptureView({
  meeting,
  draftTitle,
  onDraftTitleChange,
  devices,
  selectedMicId,
  onSelectMic,
  mode,
  onModeChange,
  sttProvider,
  hasDeepgramApiKey,
  elapsedMs,
  micLevelDbfs,
  systemLevelDbfs,
  segments,
  partials,
  gaps,
  reconnecting,
  errorMessage,
  busy,
  onStart,
  onPause,
  onResume,
  onStop,
  onRetry,
  onOpenSaved,
  notes,
  onNotesChange,
  onSaveNotes,
}: ActiveCaptureViewProps) {
  const status = meeting?.status ?? "draft";
  const activeProvider: SttProvider = meeting?.sttProvider ?? sttProvider;
  const isDeepgram = activeProvider === "deepgram";
  const missingDeepgramKey = sttProvider === "deepgram" && !hasDeepgramApiKey;
  const latestGap = gaps[gaps.length - 1] ?? null;
  const micPct = dbfsToMeterPercent(micLevelDbfs);
  const sysPct = dbfsToMeterPercent(systemLevelDbfs);
  const notesDebounceRef = useRef<number | null>(null);
  const lastSavedNotesRef = useRef(notes);
  const lastMeetingIdRef = useRef<string | null>(meeting?.id ?? null);
  const [notesError, setNotesError] = useState<string | null>(null);

  if (lastMeetingIdRef.current !== (meeting?.id ?? null)) {
    lastMeetingIdRef.current = meeting?.id ?? null;
    lastSavedNotesRef.current = notes;
    if (notesError !== null) setNotesError(null);
  }

  useEffect(() => {
    return () => {
      if (notesDebounceRef.current !== null) {
        window.clearTimeout(notesDebounceRef.current);
      }
    };
  }, []);

  const persistNotes = async (value: string) => {
    if (value === lastSavedNotesRef.current) return;
    try {
      await onSaveNotes(value);
      lastSavedNotesRef.current = value;
      setNotesError(null);
    } catch (err) {
      setNotesError(extractErrorMessage(err));
    }
  };

  const flushNotes = (value: string) => {
    if (notesDebounceRef.current !== null) {
      window.clearTimeout(notesDebounceRef.current);
      notesDebounceRef.current = null;
    }
    void persistNotes(value);
  };

  const handleNotesChange = (value: string) => {
    onNotesChange(value);
    if (notesDebounceRef.current !== null) {
      window.clearTimeout(notesDebounceRef.current);
    }
    notesDebounceRef.current = window.setTimeout(() => {
      notesDebounceRef.current = null;
      void persistNotes(value);
    }, 600);
  };

  if (status === "draft") {
    return (
      <div className="flex flex-1 flex-col items-center justify-center p-6">
        <div className="w-full max-w-[520px] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7">
          <div className="flex items-center justify-between gap-2">
            <h1 className="text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
              Nova reunião
            </h1>
            <span className="inline-flex items-center gap-1.5 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2.5 py-0.5 text-[11px] font-medium text-[var(--text-secondary)]">
              {sttProvider === "deepgram" ? (
                <>
                  <Cloud className="h-3 w-3" />
                  Deepgram
                </>
              ) : (
                <>
                  <Cpu className="h-3 w-3" />
                  Local
                </>
              )}
            </span>
          </div>
          <p className="mt-1.5 text-sm text-[var(--text-secondary)]">
            {sttProvider === "deepgram"
              ? "Captura do microfone e do áudio do sistema com streaming ao vivo na Deepgram Nova-3 (mip_opt_out=true)."
              : "Captura local do microfone e do áudio do sistema, com transcrição offline pelo Whisper small."}
          </p>

          <div className="mt-5 space-y-4">
            <div>
              <label
                htmlFor="draft-meeting-title"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
                Título (opcional)
              </label>
              <input
                id="draft-meeting-title"
                type="text"
                value={draftTitle}
                onChange={(e) => onDraftTitleChange(e.target.value)}
                placeholder="Ex.: Alinhamento semanal de produto"
                className="mt-1.5 h-9 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
              />
            </div>

            <div>
              <label
                htmlFor="draft-mic-select"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
                Microfone
              </label>
              <select
                id="draft-mic-select"
                value={selectedMicId}
                onChange={(e) => onSelectMic(e.target.value)}
                className="mt-1.5 h-9 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)]"
              >
                {devices.length === 0 && <option value="">Padrão do Windows</option>}
                {devices.map((dev) => (
                  <option key={dev.id} value={dev.id}>
                    {dev.name}
                  </option>
                ))}
              </select>
            </div>

            {sttProvider === "local_whisper" && (
              <div>
                <span className="block text-xs font-medium text-[var(--text-secondary)]">
                  Modo de transcrição
                </span>
                <div className="mt-1.5 grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    onClick={() => onModeChange("live")}
                    className={`rounded-[8px] border p-3 text-left text-xs transition-colors ${
                      mode === "live"
                        ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                        : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                    }`}
                  >
                    <div className="font-medium">Ao vivo</div>
                    <div className="mt-0.5 text-[var(--text-muted)]">
                      Exibe falas durante a chamada
                    </div>
                  </button>
                  <button
                    type="button"
                    onClick={() => onModeChange("post_meeting")}
                    className={`rounded-[8px] border p-3 text-left text-xs transition-colors ${
                      mode === "post_meeting"
                        ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                        : "border-[var(--border-strong)] bg-[var(--bg-surface)] text-[var(--text-secondary)]"
                    }`}
                  >
                    <div className="font-medium">Processar ao encerrar</div>
                    <div className="mt-0.5 text-[var(--text-muted)]">
                      Poupa CPU durante a chamada
                    </div>
                  </button>
                </div>
              </div>
            )}
          </div>

          {missingDeepgramKey && (
            <p
              role="alert"
              className="mt-4 rounded-[8px] border border-[var(--warning)] bg-[var(--warning-tint)] p-3 text-xs text-[var(--warning)]"
            >
              Cadastre uma API key da Deepgram nos Ajustes antes de iniciar a gravação na nuvem.
            </p>
          )}

          {errorMessage && (
            <p
              role="alert"
              className="mt-4 rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] p-3 text-xs text-[var(--danger)]"
            >
              {errorMessage}
            </p>
          )}

          <div className="mt-6 flex justify-end">
            <Button variant="primary" onClick={onStart} disabled={busy || missingDeepgramKey}>
              <Mic className="h-4 w-4" />
              Iniciar gravação
            </Button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <div className="flex flex-1 flex-col overflow-hidden">
      <header className="flex h-14 shrink-0 items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--bg-canvas)] px-6">
        <div className="flex min-w-0 items-center gap-3">
          <h1 className="truncate text-[15px] font-semibold text-[var(--text-primary)]">
            {meeting?.title.trim() || "Reunião sem título"}
          </h1>

          <span className="inline-flex shrink-0 items-center gap-1 rounded-full border border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium whitespace-nowrap text-[var(--text-secondary)]">
            {isDeepgram ? "Deepgram" : "Local"}
          </span>

          {reconnecting && (
            <span
              role="status"
              className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--warning-tint)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--warning)]"
            >
              <WifiOff className="h-3.5 w-3.5" />
              Reconectando à Deepgram…
            </span>
          )}

          {status === "recording" && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--danger-tint)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--danger)]">
              <span className="h-2 w-2 rounded-full bg-[var(--danger)] animate-rec-pulse" />
              Gravando · <span className="font-mono-tabular">{formatDurationMs(elapsedMs)}</span>
            </span>
          )}

          {status === "paused" && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--warning-tint)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--warning)]">
              Pausada · <span className="font-mono-tabular">{formatDurationMs(elapsedMs)}</span>
            </span>
          )}

          {status === "finalizing" && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--bg-subtle)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--text-secondary)]">
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
              Finalizando transcrição…
            </span>
          )}

          {status === "failed" && (
            <span className="inline-flex shrink-0 items-center gap-1.5 rounded-full bg-[var(--danger-tint)] px-2.5 py-1 text-xs font-medium whitespace-nowrap text-[var(--danger)]">
              Falha ({meeting?.failedStage ?? "captura"})
            </span>
          )}
        </div>

        <div className="flex shrink-0 items-center gap-2">
          {(status === "recording" || status === "paused") && (
            <div className="mr-2 hidden items-center gap-3 text-[11px] text-[var(--text-muted)] md:flex">
              <span className="inline-flex items-center gap-1">
                <Mic className="h-3 w-3" />
                <span className="font-mono-tabular">{micPct}%</span>
              </span>
              <span className="inline-flex items-center gap-1">
                <Volume2 className="h-3 w-3" />
                <span className="font-mono-tabular">{sysPct}%</span>
              </span>
            </div>
          )}

          {status === "recording" && (
            <>
              <Button variant="secondary" size="sm" onClick={onPause} disabled={busy}>
                <Pause className="h-3.5 w-3.5" />
                Pausar
              </Button>
              <Button variant="primary" size="sm" onClick={onStop} disabled={busy}>
                <Square className="h-3 w-3" />
                Encerrar
              </Button>
            </>
          )}

          {status === "paused" && (
            <>
              <Button variant="secondary" size="sm" onClick={onResume} disabled={busy}>
                <Play className="h-3.5 w-3.5" />
                Retomar
              </Button>
              <Button variant="primary" size="sm" onClick={onStop} disabled={busy}>
                <Square className="h-3 w-3" />
                Encerrar
              </Button>
            </>
          )}
        </div>
      </header>

      {latestGap && (
        <div
          role="alert"
          className="flex items-center justify-between gap-3 border-b border-[var(--border-subtle)] bg-[var(--warning-tint)] px-6 py-2.5 text-xs text-[var(--warning)]"
        >
          <div className="flex items-center gap-2">
            <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
            <span>{formatGapSummary(latestGap)}</span>
          </div>
          <span className="font-mono-tabular shrink-0">
            {formatDurationMs(latestGap.startMs)} · {gaps.length}{" "}
            {gaps.length === 1 ? "lacuna" : "lacunas"}
          </span>
        </div>
      )}

      {status === "finalizing" && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-subtle)] px-6 py-2.5 text-xs text-[var(--text-secondary)]">
          Transcrevendo os últimos buffers locais. O áudio temporário será descartado
          automaticamente assim que concluir.
        </div>
      )}

      {status === "failed" && (
        <div
          role="alert"
          className="flex flex-wrap items-center justify-between gap-3 border-b border-[var(--danger)] bg-[var(--danger-tint)] px-6 py-3 text-xs text-[var(--danger)]"
        >
          <div>
            <strong>Falha na etapa: {meeting?.failedStage ?? "desconhecida"}.</strong> Os segmentos
            já transcritos foram preservados no banco local.
            {errorMessage ? ` (${errorMessage})` : ""}
          </div>
          <div className="flex items-center gap-2">
            <Button variant="secondary" size="sm" onClick={onOpenSaved}>
              Abrir o que foi salvo
            </Button>
            {meeting?.failedStage !== "persistence" && (
              <Button variant="primary" size="sm" onClick={onRetry} disabled={busy}>
                <RotateCcw className="h-3.5 w-3.5" />
                Tentar novamente
              </Button>
            )}
          </div>
        </div>
      )}

      {errorMessage && status !== "failed" && (
        <div
          role="alert"
          className="border-b border-[var(--danger)] bg-[var(--danger-tint)] px-6 py-2.5 text-xs text-[var(--danger)]"
        >
          {errorMessage}
        </div>
      )}

      {(status === "recording" || status === "paused" || status === "finalizing") && (
        <div className="border-b border-[var(--border-subtle)] bg-[var(--bg-surface)] px-6 py-3">
          <div className="mx-auto max-w-[680px]">
            <label
              htmlFor="active-meeting-notes"
              className="block text-[11px] font-medium text-[var(--text-secondary)]"
            >
              Anotações manuais (salvas localmente)
            </label>
            <textarea
              id="active-meeting-notes"
              rows={2}
              value={notes}
              onChange={(e) => handleNotesChange(e.target.value)}
              onBlur={(e) => {
                flushNotes(e.target.value);
              }}
              placeholder="Anote pontos importantes, decisões ou lembretes durante a reunião…"
              className="mt-1 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-2 text-xs text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
            />
            {notesError && (
              <p role="alert" className="mt-1.5 text-xs text-[var(--danger)]">
                {notesError}
              </p>
            )}
          </div>
        </div>
      )}

      <TranscriptFeed
        segments={segments}
        partials={partials}
        gaps={gaps}
        showTopFade
        autoScroll={status === "recording"}
        emptyMessage={
          !isDeepgram && mode === "post_meeting"
            ? "Modo pós-reunião ativo: a transcrição será gerada ao encerrar a gravação."
            : "Ouvindo microfone e áudio do sistema… As falas aparecerão aqui."
        }
      />
    </div>
  );
}
