import type { CaptureGap, TranscriptSegment } from "@pauta/shared";
import { Mic, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useState } from "react";
import { ActiveCaptureView } from "./components/ActiveCaptureView.tsx";
import { MeetingDetailView } from "./components/MeetingDetailView.tsx";
import { OnboardingWizard } from "./components/OnboardingWizard.tsx";
import { PillWindow } from "./components/PillWindow.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Button } from "./components/ui/Primitives.tsx";
import {
  type AppStatus,
  type AudioDevice,
  createTauriBackend,
  type DesktopBackend,
  type DownloadProgress,
  extractErrorMessage,
  type MeetingDetailDto,
  type MeetingDto,
  type TranscriptionMode,
} from "./lib/backend.ts";
import {
  applyTheme,
  loadThemePreference,
  saveThemePreference,
  type ThemePreference,
} from "./lib/theme.ts";

type ViewState = { kind: "empty" } | { kind: "capture" } | { kind: "detail"; meetingId: string };

export function App({ backend: injectedBackend }: { backend?: DesktopBackend } = {}) {
  const backend = useMemo(() => injectedBackend ?? createTauriBackend(), [injectedBackend]);
  const isPillRoute = window.location.hash === "#/pill";

  const [theme, setTheme] = useState<ThemePreference>(() => loadThemePreference());
  const [appStatus, setAppStatus] = useState<AppStatus | null>(null);
  const [onboardingDone, setOnboardingDone] = useState(false);
  const [downloadProgress, setDownloadProgress] = useState<DownloadProgress | null>(null);
  const [modelError, setModelError] = useState<string | null>(null);

  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [meetings, setMeetings] = useState<MeetingDto[]>([]);
  const [view, setView] = useState<ViewState>({ kind: "empty" });
  const [selectedDetail, setSelectedDetail] = useState<MeetingDetailDto | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);

  // Estado da captura ativa
  const [draftTitle, setDraftTitle] = useState("");
  const [selectedMicId, setSelectedMicId] = useState("");
  const [mode, setMode] = useState<TranscriptionMode>("live");
  const [activeMeeting, setActiveMeeting] = useState<MeetingDto | null>(null);
  const [liveSegments, setLiveSegments] = useState<TranscriptSegment[]>([]);
  const [liveGaps, setLiveGaps] = useState<CaptureGap[]>([]);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [micLevelDbfs, setMicLevelDbfs] = useState(-100);
  const [systemLevelDbfs, setSystemLevelDbfs] = useState(-100);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    applyTheme(theme);
    saveThemePreference(theme);
  }, [theme]);

  const refreshMeetings = useCallback(async () => {
    const list = await backend.listMeetings();
    setMeetings(list);
  }, [backend]);

  useEffect(() => {
    if (isPillRoute) return;
    let active = true;

    void Promise.all([backend.getAppStatus(), backend.listMeetings(), backend.listMicrophones()])
      .then(([status, list, mics]) => {
        if (!active) return;
        setAppStatus(status);
        setOnboardingDone(status.consentAccepted && status.model.status === "ready");
        setSelectedMicId(
          status.microphoneId ?? mics.find((d) => d.isDefault)?.id ?? mics[0]?.id ?? "",
        );
        setMode(status.transcriptionMode);
        setMeetings(list);
        setDevices(mics);
      })
      .catch(() => {});

    return () => {
      active = false;
    };
  }, [backend, isPillRoute]);

  useEffect(() => {
    if (isPillRoute) return;
    let active = true;
    const unlisteners: Array<() => void> = [];

    void Promise.all([
      backend.onModelProgress((p) => {
        if (active) setDownloadProgress(p);
      }),
      backend.onModelStatus((info) => {
        if (!active) return;
        setAppStatus((prev) => (prev ? { ...prev, model: info } : prev));
        if (info.status === "ready") {
          setModelError(null);
        }
      }),
      backend.onModelError((err) => {
        if (active) setModelError(err.message);
      }),
      backend.onMeetingStatus((meeting) => {
        if (!active) return;
        setMeetings((prev) => {
          const exists = prev.some((m) => m.id === meeting.id);
          return exists ? prev.map((m) => (m.id === meeting.id ? meeting : m)) : [meeting, ...prev];
        });
        setActiveMeeting((prev) => (prev && prev.id === meeting.id ? meeting : prev));
        if (meeting.status === "transcribed") {
          void backend.getMeeting(meeting.id).then((detail) => {
            if (!active) return;
            setSelectedDetail(detail);
            setView({ kind: "detail", meetingId: meeting.id });
          });
        }
      }),
      backend.onTranscriptSegments(({ meetingId, segments }) => {
        if (!active) return;
        setLiveSegments((prev) => {
          if (activeMeeting && activeMeeting.id !== meetingId) return prev;
          const byId = new Map(prev.map((s) => [s.id, s]));
          for (const seg of segments) {
            byId.set(seg.id, seg);
          }
          return Array.from(byId.values()).sort((a, b) => a.startMs - b.startMs);
        });
      }),
      backend.onCaptureGap(({ meetingId, gap }) => {
        if (!active) return;
        setLiveGaps((prev) => {
          if (activeMeeting && activeMeeting.id !== meetingId) return prev;
          if (prev.some((g) => g.id === gap.id)) return prev;
          return [...prev, gap];
        });
      }),
      backend.onCaptureLevel(({ source, level }) => {
        if (!active) return;
        if (source === "microphone") setMicLevelDbfs(level.rmsDbfs);
        else setSystemLevelDbfs(level.rmsDbfs);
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
      for (const fn of unlisteners) fn();
    };
  }, [activeMeeting, backend, isPillRoute]);

  useEffect(() => {
    if (activeMeeting?.status !== "recording") return;
    let active = true;
    const timer = window.setInterval(() => {
      void backend
        .recordingElapsedMs()
        .then((ms) => {
          if (active && ms !== null) setElapsedMs(ms);
        })
        .catch(() => {});
    }, 1000);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [activeMeeting?.status, backend]);

  if (isPillRoute) {
    return <PillWindow backend={backend} />;
  }

  if (!appStatus) {
    return (
      <div className="flex h-full items-center justify-center bg-[var(--bg-canvas)] text-sm text-[var(--text-muted)]">
        Carregando Pauta…
      </div>
    );
  }

  if (!onboardingDone) {
    return (
      <OnboardingWizard
        backend={backend}
        initialConsent={appStatus.consentAccepted}
        initialMicId={appStatus.microphoneId}
        model={appStatus.model}
        downloadProgress={downloadProgress}
        modelError={modelError}
        onComplete={() => setOnboardingDone(true)}
      />
    );
  }

  const handleOpenNewMeeting = () => {
    setDraftTitle("");
    setActiveMeeting(null);
    setLiveSegments([]);
    setLiveGaps([]);
    setElapsedMs(0);
    setCaptureError(null);
    setView({ kind: "capture" });
  };

  const handleSelectMeeting = async (id: string) => {
    if (activeMeeting && activeMeeting.id === id && activeMeeting.status !== "transcribed") {
      setView({ kind: "capture" });
      return;
    }
    const detail = await backend.getMeeting(id);
    setSelectedDetail(detail);
    setView({ kind: "detail", meetingId: id });
  };

  const handleStartRecording = async () => {
    setBusy(true);
    setCaptureError(null);
    try {
      const m = await backend.startRecording({
        title: draftTitle.trim() || undefined,
        microphoneId: selectedMicId || undefined,
        mode,
      });
      setActiveMeeting(m);
      setLiveSegments([]);
      setLiveGaps([]);
      setElapsedMs(0);
      await refreshMeetings();
    } catch (err) {
      setCaptureError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handlePause = async () => {
    setBusy(true);
    try {
      setActiveMeeting(await backend.pauseRecording());
    } catch (err) {
      setCaptureError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleResume = async () => {
    setBusy(true);
    try {
      setActiveMeeting(await backend.resumeRecording());
    } catch (err) {
      setCaptureError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStop = async () => {
    setBusy(true);
    try {
      setActiveMeeting(await backend.stopRecording());
    } catch (err) {
      setCaptureError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRetry = async () => {
    if (!activeMeeting) return;
    setBusy(true);
    setCaptureError(null);
    try {
      setActiveMeeting(await backend.retryMeeting(activeMeeting.id));
    } catch (err) {
      setCaptureError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleRename = async (id: string, title: string) => {
    const updated = await backend.renameMeeting(id, title);
    setMeetings((prev) => prev.map((m) => (m.id === id ? updated : m)));
    setSelectedDetail((prev) =>
      prev && prev.meeting.id === id ? { ...prev, meeting: updated } : prev,
    );
  };

  const handleDelete = async (id: string) => {
    await backend.deleteMeeting(id);
    setMeetings((prev) => prev.filter((m) => m.id !== id));
    if (selectedDetail?.meeting.id === id) {
      setSelectedDetail(null);
      setView({ kind: "empty" });
    }
  };

  const isRecording = activeMeeting?.status === "recording";

  return (
    <div className="flex h-full w-full overflow-hidden bg-[var(--bg-canvas)] text-[var(--text-primary)]">
      <Sidebar
        meetings={meetings}
        selectedMeetingId={
          view.kind === "detail"
            ? view.meetingId
            : view.kind === "capture"
              ? (activeMeeting?.id ?? null)
              : null
        }
        activeMeetingId={
          activeMeeting &&
          (activeMeeting.status === "recording" || activeMeeting.status === "paused")
            ? activeMeeting.id
            : null
        }
        isRecording={isRecording}
        model={appStatus.model}
        onNewMeeting={handleOpenNewMeeting}
        onSelectMeeting={(id) => void handleSelectMeeting(id)}
        onOpenSettings={() => setSettingsOpen(true)}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {view.kind === "capture" ? (
          <ActiveCaptureView
            meeting={activeMeeting}
            draftTitle={draftTitle}
            onDraftTitleChange={setDraftTitle}
            devices={devices}
            selectedMicId={selectedMicId}
            onSelectMic={(id) => {
              setSelectedMicId(id);
              void backend.setMicrophone(id);
            }}
            mode={mode}
            onModeChange={(next) => {
              setMode(next);
              void backend.setTranscriptionMode(next);
            }}
            elapsedMs={elapsedMs}
            micLevelDbfs={micLevelDbfs}
            systemLevelDbfs={systemLevelDbfs}
            segments={liveSegments}
            gaps={liveGaps}
            errorMessage={captureError}
            busy={busy}
            onStart={() => void handleStartRecording()}
            onPause={() => void handlePause()}
            onResume={() => void handleResume()}
            onStop={() => void handleStop()}
            onRetry={() => void handleRetry()}
            onOpenSaved={() => {
              if (activeMeeting) void handleSelectMeeting(activeMeeting.id);
            }}
          />
        ) : view.kind === "detail" && selectedDetail ? (
          <MeetingDetailView
            detail={selectedDetail}
            onRename={handleRename}
            onDelete={handleDelete}
          />
        ) : (
          <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
            <div className="max-w-sm">
              <div className="mx-auto flex h-11 w-11 items-center justify-center rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] text-[var(--text-secondary)]">
                <Mic className="h-5 w-5" />
              </div>
              <h1 className="mt-4 text-lg font-semibold tracking-[-0.02em] text-[var(--text-primary)]">
                {meetings.length === 0 ? "Nenhuma reunião gravada ainda" : "Selecione uma reunião"}
              </h1>
              <p className="mt-1.5 text-sm leading-relaxed text-[var(--text-secondary)]">
                Tudo fica salvo localmente em SQLite e o áudio temporário é descartado
                automaticamente ao encerrar a transcrição.
              </p>
              <div className="mt-5">
                <Button variant="primary" onClick={handleOpenNewMeeting}>
                  <Plus className="h-4 w-4" />
                  Iniciar primeira reunião
                </Button>
              </div>
            </div>
          </div>
        )}
      </main>

      <SettingsDialog
        open={settingsOpen}
        devices={devices}
        selectedMicId={selectedMicId}
        mode={mode}
        theme={theme}
        model={appStatus.model}
        onSelectMic={(id) => {
          setSelectedMicId(id);
          void backend.setMicrophone(id);
        }}
        onModeChange={(next) => {
          setMode(next);
          void backend.setTranscriptionMode(next);
        }}
        onThemeChange={setTheme}
        onVerifyModel={() => {
          void backend.verifyModel();
        }}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
