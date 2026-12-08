import type {
  AudioSource,
  CaptureGap,
  DeepgramRegion,
  SttProvider,
  TranscriptSegment,
} from "@pauta/shared";
import { Mic, Plus } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { ActiveCaptureView } from "./components/ActiveCaptureView.tsx";
import { AutomationsView } from "./components/AutomationsView.tsx";
import { MeetingDetailView } from "./components/MeetingDetailView.tsx";
import { OnboardingWizard } from "./components/OnboardingWizard.tsx";
import { PillWindow } from "./components/PillWindow.tsx";
import { SettingsDialog } from "./components/SettingsDialog.tsx";
import { Sidebar } from "./components/Sidebar.tsx";
import { Button } from "./components/ui/Primitives.tsx";
import { WorkspaceSearchView } from "./components/WorkspaceSearchView.tsx";
import {
  type ActionItemStatus,
  type AppStatus,
  type AudioDevice,
  createTauriBackend,
  type DesktopBackend,
  type DownloadProgress,
  extractErrorMessage,
  type MeetingDetailDto,
  type MeetingDto,
  type MeetingVisibility,
  type SummaryTemplate,
  type SyncReport,
  type TranscriptionMode,
  type WorkspaceSummary,
} from "./lib/backend.ts";
import {
  applyTheme,
  loadThemePreference,
  saveThemePreference,
  subscribeSystemTheme,
  type ThemePreference,
} from "./lib/theme.ts";

type ViewState =
  | { kind: "empty" }
  | { kind: "capture" }
  | { kind: "detail"; meetingId: string; searchScope?: string }
  | { kind: "search" }
  | { kind: "automations" };

function mergeGaps(existing: CaptureGap[], incoming: CaptureGap[]): CaptureGap[] {
  const byId = new Map(existing.map((g) => [g.id, g]));
  for (const gap of incoming) {
    byId.set(gap.id, gap);
  }
  return Array.from(byId.values()).sort((a, b) => a.startMs - b.startMs);
}

function mergeSegments(
  existing: TranscriptSegment[],
  incoming: TranscriptSegment[],
): TranscriptSegment[] {
  const byId = new Map(existing.map((s) => [s.id, s]));
  for (const seg of incoming) {
    byId.set(seg.id, seg);
  }
  return Array.from(byId.values()).sort((a, b) => a.startMs - b.startMs);
}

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
  const [templates, setTemplates] = useState<SummaryTemplate[]>([]);
  const [workspaces, setWorkspaces] = useState<WorkspaceSummary[]>([]);
  const [view, setView] = useState<ViewState>({ kind: "empty" });
  const [selectedDetail, setSelectedDetail] = useState<MeetingDetailDto | null>(null);
  // Geração do escopo da conta Pauta: muda a cada reconciliação de conta/workspace e a
  // cada troca de usuário ou workspace, descartando respostas de pergunta em voo (Spec 006).
  const [scopeGeneration, setScopeGeneration] = useState(0);
  const [changingPautaScope, setChangingPautaScope] = useState(false);
  const scopeUserId = appStatus?.account?.connected ? appStatus.account.userId : null;
  const scopeWorkspaceId = appStatus?.account?.connected
    ? appStatus.account.activeWorkspaceId
    : null;
  const scopeApiBaseUrl = appStatus?.account?.apiBaseUrl;
  const automationScope = useMemo(() => {
    if (changingPautaScope || !scopeUserId || !scopeWorkspaceId || !scopeApiBaseUrl) return null;
    return { userId: scopeUserId, workspaceId: scopeWorkspaceId, apiBaseUrl: scopeApiBaseUrl };
  }, [changingPautaScope, scopeUserId, scopeWorkspaceId, scopeApiBaseUrl]);
  // biome-ignore lint/correctness/useExhaustiveDependencies: a geração muda quando conta ou workspace mudam.
  useEffect(() => {
    setScopeGeneration((g) => g + 1);
  }, [scopeUserId, scopeWorkspaceId]);
  // Busca global (Spec 006 — Fatia 2): exige só conta Pauta e workspace ativo, nunca o Codex.
  const searchScopeKey =
    backend.searchWorkspace && scopeUserId && scopeWorkspaceId
      ? `${scopeUserId}|${scopeWorkspaceId}#${scopeGeneration}`
      : null;
  const searchScopeRef = useRef<{ key: string | null; workspaceId: string | null }>({
    key: null,
    workspaceId: null,
  });
  searchScopeRef.current = { key: searchScopeKey, workspaceId: scopeWorkspaceId };
  const searchViewRef = useRef(false);
  searchViewRef.current = view.kind === "search";
  const sourceNavigationRef = useRef(0);
  const [focusSegment, setFocusSegment] = useState<{ segmentId: string; nonce: number } | null>(
    null,
  );
  const [globalError, setGlobalError] = useState<string | null>(null);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [settingsError, setSettingsError] = useState<string | null>(null);
  const [verifyingModel, setVerifyingModel] = useState(false);

  // Estado da captura ativa
  const [draftTitle, setDraftTitle] = useState("");
  const [selectedMicId, setSelectedMicId] = useState("");
  const [mode, setMode] = useState<TranscriptionMode>("live");
  const [activeMeeting, setActiveMeeting] = useState<MeetingDto | null>(null);
  const [liveSegments, setLiveSegments] = useState<TranscriptSegment[]>([]);
  const [livePartials, setLivePartials] = useState<Partial<Record<AudioSource, TranscriptSegment>>>(
    {},
  );
  const [liveGaps, setLiveGaps] = useState<CaptureGap[]>([]);
  const [liveNotes, setLiveNotes] = useState("");
  const [reconnecting, setReconnecting] = useState(false);
  const [elapsedMs, setElapsedMs] = useState(0);
  const [micLevelDbfs, setMicLevelDbfs] = useState(-100);
  const [systemLevelDbfs, setSystemLevelDbfs] = useState(-100);
  const [captureError, setCaptureError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  // Ref estável para evitar recriar listeners e perder lacunas/segmentos durante transições
  const activeMeetingIdRef = useRef<string | null>(null);
  const selectedMeetingIdRef = useRef<string | null>(null);
  const activeMeetingLiveRef = useRef(false);
  const startingCaptureRef = useRef(false);
  const pendingSegmentsRef = useRef<Map<string, TranscriptSegment[]>>(new Map());
  const pendingGapsRef = useRef<Map<string, CaptureGap[]>>(new Map());

  useEffect(() => {
    activeMeetingIdRef.current = activeMeeting?.id ?? null;
    activeMeetingLiveRef.current =
      activeMeeting !== null &&
      (activeMeeting.status === "recording" ||
        activeMeeting.status === "paused" ||
        activeMeeting.status === "finalizing");
  }, [activeMeeting]);

  useEffect(() => {
    selectedMeetingIdRef.current = view.kind === "detail" ? view.meetingId : null;
  }, [view]);

  useEffect(() => {
    applyTheme(theme);
    saveThemePreference(theme);
    return subscribeSystemTheme(theme, () => applyTheme(theme));
  }, [theme]);

  const refreshMeetings = useCallback(async () => {
    const list = await backend.listMeetings();
    setMeetings(list);
  }, [backend]);

  // Hidratação inicial (incluindo restauração de sessão ativa ao reabrir a janela)
  useEffect(() => {
    if (isPillRoute) return;
    let active = true;

    void Promise.all([
      backend.getAppStatus(),
      backend.listMeetings(),
      backend.listMicrophones(),
      backend.listSummaryTemplates(),
    ])
      .then(async ([status, list, mics, tpls]) => {
        if (!active) return;
        setAppStatus(status);
        setOnboardingDone(
          status.consentAccepted &&
            (status.sttProvider === "deepgram"
              ? status.hasDeepgramApiKey
              : status.model.status === "ready"),
        );
        setSelectedMicId(
          status.microphoneId ?? mics.find((d) => d.isDefault)?.id ?? mics[0]?.id ?? "",
        );
        setMode(status.transcriptionMode);
        setMeetings(list);
        setDevices(mics);
        setTemplates(tpls);
        // INV-04: sem workspace ativo selecionado, não dispara chamadas HTTP no startup.
        if (
          status.account?.connected &&
          status.account.activeWorkspaceId &&
          backend.pautaListWorkspaces
        ) {
          void backend
            .pautaListWorkspaces()
            .then((wsList) => {
              if (active) setWorkspaces(wsList);
            })
            .catch(() => {});
        }

        if (status.activeMeetingId) {
          activeMeetingIdRef.current = status.activeMeetingId;
          activeMeetingLiveRef.current = true;
          try {
            const [detail, ms] = await Promise.all([
              backend.getMeeting(status.activeMeetingId),
              backend.recordingElapsedMs(),
            ]);
            if (!active) return;
            setActiveMeeting(detail.meeting);
            setLiveSegments((prev) => mergeSegments(prev, detail.segments));
            setLiveGaps((prev) => mergeGaps(prev, detail.gaps));
            setLiveNotes(detail.notes);
            setElapsedMs(ms ?? detail.meeting.durationMs);
            setView({ kind: "capture" });
          } catch (err) {
            if (active) setGlobalError(extractErrorMessage(err));
          }
        }
      })
      .catch((err) => {
        if (active) setGlobalError(extractErrorMessage(err));
      });

    return () => {
      active = false;
    };
  }, [backend, isPillRoute]);

  // Listeners estáveis (montados uma única vez para nunca perder eventos INV-03)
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
        setSelectedDetail((prev) =>
          prev && prev.meeting.id === meeting.id ? { ...prev, meeting } : prev,
        );
        const isCurrent = activeMeetingIdRef.current === meeting.id;
        const isNewRecording =
          startingCaptureRef.current &&
          activeMeetingIdRef.current === null &&
          meeting.status === "recording";
        if (isCurrent || isNewRecording) {
          activeMeetingIdRef.current = meeting.id;
          activeMeetingLiveRef.current =
            meeting.status === "recording" ||
            meeting.status === "paused" ||
            meeting.status === "finalizing";
          setActiveMeeting(meeting);
        }
        if ((meeting.status === "transcribed" || meeting.status === "failed") && isCurrent) {
          activeMeetingLiveRef.current = false;
          setLivePartials({});
          setReconnecting(false);
        }
        if (meeting.status === "transcribed" && isCurrent) {
          void backend
            .getMeeting(meeting.id)
            .then((detail) => {
              if (!active) return;
              setSelectedDetail(detail);
              setView({ kind: "detail", meetingId: meeting.id });
            })
            .catch((err) => {
              if (active) setGlobalError(extractErrorMessage(err));
            });
        }
      }),
      backend.onTranscriptSegments(({ meetingId, segments }) => {
        if (!active) return;
        const currentId = activeMeetingIdRef.current;
        if (currentId === meetingId) {
          setLiveSegments((prev) => mergeSegments(prev, segments));
          setLivePartials((prev) => {
            const next = { ...prev };
            for (const seg of segments) {
              delete next[seg.source];
            }
            return next;
          });
          return;
        }
        if (currentId === null && startingCaptureRef.current) {
          const prev = pendingSegmentsRef.current.get(meetingId) ?? [];
          pendingSegmentsRef.current.set(meetingId, mergeSegments(prev, segments));
        }
      }),
      backend.onTranscriptPartial(({ meetingId, segment }) => {
        if (!active) return;
        if (activeMeetingIdRef.current === meetingId && activeMeetingLiveRef.current) {
          setLivePartials((prev) => ({ ...prev, [segment.source]: segment }));
        }
      }),
      backend.onSttReconnecting(({ meetingId, reconnecting: isReconnecting }) => {
        if (!active) return;
        if (activeMeetingIdRef.current === meetingId && activeMeetingLiveRef.current) {
          setReconnecting(isReconnecting);
        }
      }),
      backend.onCaptureGap(({ meetingId, gap }) => {
        if (!active) return;
        const currentId = activeMeetingIdRef.current;
        if (currentId === meetingId) {
          setLiveGaps((prev) => mergeGaps(prev, [gap]));
          return;
        }
        if (currentId === null && startingCaptureRef.current) {
          const prev = pendingGapsRef.current.get(meetingId) ?? [];
          pendingGapsRef.current.set(meetingId, mergeGaps(prev, [gap]));
        }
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
  }, [backend, isPillRoute]);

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
        {globalError ?? "Carregando Pauta…"}
      </div>
    );
  }

  const refreshAppStatus = async () => {
    const next = await backend.getAppStatus();
    setAppStatus(next);
    return next;
  };

  const handlePautaLogin = async (apiBaseUrl: string, email: string, password: string) => {
    if (!backend.pautaLogin) return;
    setSettingsError(null);
    try {
      const auth = await backend.pautaLogin(apiBaseUrl, email, password);
      setWorkspaces(auth.workspaces);
      await refreshAppStatus();
    } catch (err) {
      setSettingsError(extractErrorMessage(err));
      throw err;
    }
  };

  const handlePautaRegister = async (
    apiBaseUrl: string,
    name: string,
    email: string,
    password: string,
  ) => {
    if (!backend.pautaRegister) return;
    setSettingsError(null);
    try {
      const auth = await backend.pautaRegister(apiBaseUrl, name, email, password);
      setWorkspaces(auth.workspaces);
      await refreshAppStatus();
    } catch (err) {
      setSettingsError(extractErrorMessage(err));
      throw err;
    }
  };

  const reconcileAccountAndMeetings = async () => {
    setScopeGeneration((g) => g + 1);
    const [status, list] = await Promise.all([
      backend.getAppStatus().catch(() => null),
      backend.listMeetings().catch(() => null),
    ]);
    if (status) {
      setAppStatus(status);
      if (!status.account?.connected) {
        setWorkspaces([]);
      }
    }
    if (list) {
      setMeetings(list);
      if (selectedDetail && !list.some((m) => m.id === selectedDetail.meeting.id)) {
        setSelectedDetail(null);
        setView((current) =>
          current.kind === "detail" && current.meetingId === selectedDetail.meeting.id
            ? { kind: "empty" }
            : current,
        );
      }
    }
  };

  const handlePautaLogout = async () => {
    if (!backend.pautaLogout) return;
    setSettingsError(null);
    setChangingPautaScope(true);
    try {
      await backend.pautaLogout();
    } catch (err) {
      setSettingsError(extractErrorMessage(err));
    } finally {
      await reconcileAccountAndMeetings();
      setChangingPautaScope(false);
    }
  };

  const handleCreateWorkspace = async (name: string, slug: string) => {
    if (!backend.pautaCreateWorkspace) return;
    setSettingsError(null);
    setChangingPautaScope(true);
    try {
      const created = await backend.pautaCreateWorkspace(name, slug);
      setWorkspaces((prev) => [...prev.filter((w) => w.id !== created.id), created]);
    } catch (err) {
      setSettingsError(extractErrorMessage(err));
      throw err;
    } finally {
      await reconcileAccountAndMeetings();
      setChangingPautaScope(false);
    }
  };

  const handleOpenSettings = () => {
    setSettingsError(null);
    setSettingsOpen(true);
    if (appStatus.account?.connected && workspaces.length === 0 && backend.pautaListWorkspaces) {
      void backend
        .pautaListWorkspaces()
        .then((wsList) => setWorkspaces(wsList))
        .catch(() => {});
    }
  };

  const handleSelectWorkspace = async (workspaceId: string | null) => {
    if (!backend.pautaSelectWorkspace) return;
    setSettingsError(null);
    setChangingPautaScope(true);
    try {
      await backend.pautaSelectWorkspace(workspaceId);
    } catch (err) {
      setSettingsError(extractErrorMessage(err));
    } finally {
      await reconcileAccountAndMeetings();
      setChangingPautaScope(false);
    }
  };

  const handleSyncNow = async (): Promise<SyncReport | null> => {
    if (!backend.pautaSyncNow) return null;
    setSettingsError(null);
    try {
      const report = await backend.pautaSyncNow();
      await Promise.all([refreshAppStatus(), refreshMeetings()]);
      if (view.kind === "detail") {
        try {
          const fresh = await backend.getMeeting(view.meetingId);
          setSelectedDetail(fresh);
        } catch {
          setSelectedDetail(null);
          setView({ kind: "empty" });
        }
      }
      return report;
    } catch (err) {
      await refreshAppStatus().catch(() => {});
      setSettingsError(extractErrorMessage(err));
      throw err;
    }
  };

  const handleLoadWorkspaceMembers = async () => {
    const wsId = appStatus.account?.activeWorkspaceId;
    if (!wsId || !backend.pautaListWorkspaceMembers) return [];
    return backend.pautaListWorkspaceMembers(wsId);
  };

  const handleUpdateSharing = async (
    meetingId: string,
    visibility: MeetingVisibility,
    sharedWithUserIds: string[],
  ) => {
    if (!backend.pautaUpdateMeetingSharing) return;
    const updated = await backend.pautaUpdateMeetingSharing(
      meetingId,
      visibility,
      sharedWithUserIds,
    );
    setMeetings((prev) =>
      prev.map((m) =>
        m.id === meetingId
          ? { ...m, visibility: updated.visibility, syncRevision: updated.syncRevision }
          : m,
      ),
    );
    setSelectedDetail((prev) =>
      prev && prev.meeting.id === meetingId
        ? {
            ...prev,
            meeting: {
              ...prev.meeting,
              visibility: updated.visibility,
              syncRevision: updated.syncRevision,
            },
          }
        : prev,
    );
  };

  const handleProviderChange = async (provider: SttProvider) => {
    await backend.setSttProvider(provider);
    setAppStatus((prev) => (prev ? { ...prev, sttProvider: provider } : prev));
  };

  const handleRegionChange = async (region: DeepgramRegion) => {
    await backend.setDeepgramRegion(region);
    setAppStatus((prev) => (prev ? { ...prev, deepgramRegion: region } : prev));
  };

  const handleDiarizeChange = async (enabled: boolean) => {
    await backend.setDeepgramDiarize(enabled);
    setAppStatus((prev) => (prev ? { ...prev, deepgramDiarize: enabled } : prev));
  };

  const handleSaveApiKey = async (apiKey: string) => {
    await backend.setDeepgramApiKey(apiKey);
    setAppStatus((prev) => (prev ? { ...prev, hasDeepgramApiKey: true } : prev));
  };

  const handleDeleteApiKey = async () => {
    await backend.deleteDeepgramApiKey();
    setAppStatus((prev) => (prev ? { ...prev, hasDeepgramApiKey: false } : prev));
  };

  const handleStartCodexLogin = async () => {
    const status = await backend.startCodexLogin();
    setAppStatus((prev) =>
      prev
        ? {
            ...prev,
            codexConnected: status.connected,
            codexAccountLabel: status.accountLabel,
          }
        : prev,
    );
  };

  const handleDisconnectCodex = async () => {
    setScopeGeneration((g) => g + 1);
    await backend.disconnectCodex();
    setAppStatus((prev) =>
      prev ? { ...prev, codexConnected: false, codexAccountLabel: null } : prev,
    );
  };

  if (!onboardingDone) {
    return (
      <OnboardingWizard
        backend={backend}
        initialConsent={appStatus.consentAccepted}
        initialMicId={appStatus.microphoneId}
        sttProvider={appStatus.sttProvider}
        deepgramRegion={appStatus.deepgramRegion}
        deepgramDiarize={appStatus.deepgramDiarize}
        hasDeepgramApiKey={appStatus.hasDeepgramApiKey}
        model={appStatus.model}
        downloadProgress={downloadProgress}
        modelError={modelError}
        onProviderChange={handleProviderChange}
        onRegionChange={handleRegionChange}
        onDiarizeChange={handleDiarizeChange}
        onSaveApiKey={handleSaveApiKey}
        onDeleteApiKey={handleDeleteApiKey}
        onComplete={() => setOnboardingDone(true)}
      />
    );
  }

  const handleOpenNewMeeting = () => {
    setDraftTitle("");
    setActiveMeeting(null);
    activeMeetingIdRef.current = null;
    activeMeetingLiveRef.current = false;
    setLiveSegments([]);
    setLivePartials({});
    setLiveGaps([]);
    setLiveNotes("");
    setReconnecting(false);
    setElapsedMs(0);
    setCaptureError(null);
    setGlobalError(null);
    setView({ kind: "capture" });
  };

  const handleSelectMeeting = async (id: string) => {
    sourceNavigationRef.current += 1;
    setGlobalError(null);
    setFocusSegment(null);
    if (
      activeMeeting &&
      activeMeeting.id === id &&
      (activeMeeting.status === "recording" ||
        activeMeeting.status === "paused" ||
        activeMeeting.status === "finalizing")
    ) {
      setView({ kind: "capture" });
      return;
    }
    try {
      const detail = await backend.getMeeting(id);
      setSelectedDetail(detail);
      setView({ kind: "detail", meetingId: id });
    } catch (err) {
      setGlobalError(extractErrorMessage(err));
    }
  };

  const handleStartRecording = async () => {
    setBusy(true);
    setCaptureError(null);
    setGlobalError(null);
    // Limpa estado antes de iniciar para não descartar eventos emitidos durante startRecording
    setLiveSegments([]);
    setLivePartials({});
    setLiveGaps([]);
    setLiveNotes("");
    setReconnecting(false);
    setElapsedMs(0);
    pendingSegmentsRef.current.clear();
    pendingGapsRef.current.clear();
    startingCaptureRef.current = true;
    try {
      const m = await backend.startRecording({
        title: draftTitle.trim() || undefined,
        microphoneId: selectedMicId || undefined,
        mode,
        sttProvider: appStatus.sttProvider,
      });
      activeMeetingIdRef.current = m.id;
      activeMeetingLiveRef.current = true;
      setActiveMeeting(m);
      const bufferedSegments = pendingSegmentsRef.current.get(m.id) ?? [];
      const bufferedGaps = pendingGapsRef.current.get(m.id) ?? [];
      if (bufferedSegments.length > 0) {
        setLiveSegments((prev) => mergeSegments(prev, bufferedSegments));
      }
      if (bufferedGaps.length > 0) {
        setLiveGaps((prev) => mergeGaps(prev, bufferedGaps));
      }
      try {
        const detail = await backend.getMeeting(m.id);
        setLiveSegments((prev) => mergeSegments(prev, detail.segments));
        setLiveGaps((prev) => mergeGaps(prev, detail.gaps));
      } catch (err) {
        setCaptureError(extractErrorMessage(err));
      }
      await refreshMeetings();
    } catch (err) {
      setCaptureError(extractErrorMessage(err));
    } finally {
      pendingSegmentsRef.current.clear();
      pendingGapsRef.current.clear();
      startingCaptureRef.current = false;
      setBusy(false);
    }
  };

  const handlePause = async () => {
    setBusy(true);
    setCaptureError(null);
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
    setCaptureError(null);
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
    setCaptureError(null);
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
    // Remoção local invalida buscas, respostas e navegações em voo (Spec 006).
    setScopeGeneration((g) => g + 1);
    setMeetings((prev) => prev.filter((m) => m.id !== id));
    if (selectedDetail?.meeting.id === id) {
      setSelectedDetail(null);
      setView({ kind: "empty" });
    }
  };

  const handleSaveNotes = async (meetingId: string, content: string) => {
    await backend.saveMeetingNotes(meetingId, content);
    setSelectedDetail((prev) =>
      prev && prev.meeting.id === meetingId ? { ...prev, notes: content } : prev,
    );
  };

  const handleSaveCustomTemplate = async (
    id: string | null,
    name: string,
    instructions: string,
  ): Promise<SummaryTemplate> => {
    const saved = await backend.saveCustomTemplate(id, name, instructions);
    setTemplates((prev) => {
      const exists = prev.some((t) => t.id === saved.id);
      return exists ? prev.map((t) => (t.id === saved.id ? saved : t)) : [...prev, saved];
    });
    return saved;
  };

  /** A pergunta só aparece para reunião sincronizada do workspace ativo, com conta conectada. */
  const questionScopeKeyFor = (meeting: MeetingDetailDto["meeting"]): string | null => {
    const account = appStatus?.account;
    if (!backend.askMeetingQuestion || !account?.connected) return null;
    if (!account.userId || !account.activeWorkspaceId) return null;
    if (meeting.workspaceId !== account.activeWorkspaceId) return null;
    if (!meeting.syncedAt && !meeting.remoteReadonly) return null;
    return `${account.userId}|${account.activeWorkspaceId}#${scopeGeneration}`;
  };

  const handleAskQuestion = async (meetingId: string, question: string) => {
    if (view.kind === "detail" && view.searchScope !== undefined && backend.askMeetingsQuestion) {
      return backend.askMeetingsQuestion([meetingId], question);
    }
    if (!backend.askMeetingQuestion) {
      throw { code: "not_supported", message: "Perguntas não estão disponíveis nesta versão." };
    }
    return backend.askMeetingQuestion(meetingId, question);
  };

  const handleSearchWorkspace = async (query: string) => {
    if (!backend.searchWorkspace) {
      throw { code: "not_supported", message: "A busca não está disponível nesta versão." };
    }
    return backend.searchWorkspace(query);
  };

  const handleAskMeetings = async (meetingIds: string[], question: string) => {
    if (!backend.askMeetingsQuestion) {
      throw { code: "not_supported", message: "Perguntas não estão disponíveis nesta versão." };
    }
    return backend.askMeetingsQuestion(meetingIds, question);
  };

  /**
   * Abre o detalhe autorizado da fonte no escopo atual, mesmo sem cópia SQLite.
   */
  const handleOpenSearchSource = async (meetingId: string, segmentId: string) => {
    const start = searchScopeRef.current;
    if (start.key === null || !backend.getSearchSource) return false;
    const navigation = ++sourceNavigationRef.current;
    const stillCurrent = () =>
      searchViewRef.current &&
      navigation === sourceNavigationRef.current &&
      searchScopeRef.current.key === start.key &&
      searchScopeRef.current.workspaceId === start.workspaceId;
    if (!stillCurrent()) return false;
    const detail = await backend.getSearchSource(meetingId, segmentId).catch((error: unknown) => {
      if (!stillCurrent()) return null;
      throw error;
    });
    if (detail === null) return false;
    if (!stillCurrent()) return false;
    if (
      detail.meeting.workspaceId !== start.workspaceId ||
      detail.meeting.id !== meetingId ||
      !detail.segments.some((seg) => seg.id === segmentId && seg.final)
    ) {
      throw { code: "not_found", message: "Trecho não encontrado." };
    }
    setGlobalError(null);
    setSelectedDetail(detail);
    setFocusSegment((prev) => ({ segmentId, nonce: (prev?.nonce ?? 0) + 1 }));
    setView({ kind: "detail", meetingId, searchScope: start.key });
    return true;
  };

  const handleGenerateSummary = async (meetingId: string, templateId: string) => {
    const version = await backend.generateMeetingSummary(meetingId, templateId);
    const [detail] = await Promise.all([backend.getMeeting(meetingId), refreshMeetings()]);
    if (selectedMeetingIdRef.current === meetingId) {
      setSelectedDetail((prev) =>
        prev && prev.meeting.id === meetingId ? { ...detail, latestSummary: version } : prev,
      );
    }
  };

  const handleUpdateActionItem = async (
    meetingId: string,
    id: string,
    title: string,
    assignee: string | null,
    dueDate: string | null,
    status: ActionItemStatus,
  ) => {
    await backend.updateActionItem(id, title, assignee, dueDate, status);
    setSelectedDetail((prev) => {
      if (!prev || prev.meeting.id !== meetingId || !prev.latestSummary) return prev;
      return {
        ...prev,
        latestSummary: {
          ...prev.latestSummary,
          actionItems: prev.latestSummary.actionItems.map((item) =>
            item.id === id ? { ...item, title, assignee, dueDate, status } : item,
          ),
        },
      };
    });
  };

  const handleUpdateDecisionStatus = async (
    meetingId: string,
    id: string,
    status: ActionItemStatus,
  ) => {
    await backend.updateDecisionStatus(id, status);
    setSelectedDetail((prev) => {
      if (!prev || prev.meeting.id !== meetingId || !prev.latestSummary) return prev;
      return {
        ...prev,
        latestSummary: {
          ...prev.latestSummary,
          decisions: prev.latestSummary.decisions.map((dec) =>
            dec.id === id ? { ...dec, status } : dec,
          ),
        },
      };
    });
  };

  const handleVerifyModelFromSettings = async () => {
    setVerifyingModel(true);
    setSettingsError(null);
    try {
      const info = await backend.verifyModel();
      setAppStatus((prev) => (prev ? { ...prev, model: info } : prev));
    } catch (err) {
      setSettingsError(extractErrorMessage(err));
    } finally {
      setVerifyingModel(false);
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
        sttProvider={appStatus.sttProvider}
        codexConnected={appStatus.codexConnected}
        activeWorkspaceName={appStatus.account?.activeWorkspaceName ?? null}
        onOpenSearch={
          searchScopeKey
            ? () => {
                setGlobalError(null);
                setFocusSegment(null);
                setView({ kind: "search" });
              }
            : undefined
        }
        searchActive={view.kind === "search"}
        onOpenAutomations={
          backend.automations && automationScope
            ? () => {
                setGlobalError(null);
                setView({ kind: "automations" });
              }
            : undefined
        }
        automationsActive={view.kind === "automations"}
        onNewMeeting={handleOpenNewMeeting}
        onSelectMeeting={(id) => void handleSelectMeeting(id)}
        onOpenSettings={handleOpenSettings}
      />

      <main className="flex min-w-0 flex-1 flex-col overflow-hidden">
        {globalError && (
          <div
            role="alert"
            className="border-b border-[var(--danger)] bg-[var(--danger-tint)] px-6 py-2.5 text-xs text-[var(--danger)]"
          >
            {globalError}
          </div>
        )}

        {view.kind === "capture" ? (
          <ActiveCaptureView
            meeting={activeMeeting}
            draftTitle={draftTitle}
            onDraftTitleChange={setDraftTitle}
            devices={devices}
            selectedMicId={selectedMicId}
            onSelectMic={(id) => {
              setSelectedMicId(id);
              void backend
                .setMicrophone(id)
                .catch((err) => setCaptureError(extractErrorMessage(err)));
            }}
            mode={mode}
            onModeChange={(next) => {
              setMode(next);
              void backend
                .setTranscriptionMode(next)
                .catch((err) => setCaptureError(extractErrorMessage(err)));
            }}
            sttProvider={appStatus.sttProvider}
            hasDeepgramApiKey={appStatus.hasDeepgramApiKey}
            elapsedMs={elapsedMs}
            micLevelDbfs={micLevelDbfs}
            systemLevelDbfs={systemLevelDbfs}
            segments={liveSegments}
            partials={Object.values(livePartials).filter(
              (seg): seg is TranscriptSegment => seg !== undefined,
            )}
            gaps={liveGaps}
            reconnecting={reconnecting}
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
            notes={liveNotes}
            onNotesChange={setLiveNotes}
            onSaveNotes={async (content) => {
              if (!activeMeeting) return;
              await handleSaveNotes(activeMeeting.id, content);
            }}
          />
        ) : view.kind === "detail" &&
          selectedDetail &&
          (view.searchScope === undefined || view.searchScope === searchScopeKey) ? (
          <MeetingDetailView
            key={selectedDetail.meeting.id}
            detail={selectedDetail}
            codexConnected={appStatus.codexConnected}
            templates={templates}
            currentUserId={appStatus.account?.userId ?? null}
            activeWorkspaceRole={appStatus.account?.activeWorkspaceRole ?? null}
            onLoadWorkspaceMembers={handleLoadWorkspaceMembers}
            onUpdateSharing={handleUpdateSharing}
            onRename={handleRename}
            onDelete={handleDelete}
            onSaveNotes={handleSaveNotes}
            onOpenSettings={handleOpenSettings}
            onGenerateSummary={handleGenerateSummary}
            onSaveCustomTemplate={handleSaveCustomTemplate}
            onUpdateActionItem={handleUpdateActionItem}
            onUpdateDecisionStatus={handleUpdateDecisionStatus}
            questionScopeKey={questionScopeKeyFor(selectedDetail.meeting)}
            onAskQuestion={handleAskQuestion}
            onRevalidateCitation={backend.revalidateMeetingCitation}
            focusSegment={focusSegment}
          />
        ) : view.kind === "automations" && backend.automations && automationScope ? (
          <AutomationsView
            key={`${automationScope.apiBaseUrl}|${automationScope.userId}|${automationScope.workspaceId}|${appStatus.account?.activeWorkspaceRole}#${scopeGeneration}`}
            backend={backend.automations}
            scope={automationScope}
            workspaceName={appStatus.account?.activeWorkspaceName ?? null}
            role={appStatus.account?.activeWorkspaceRole ?? null}
          />
        ) : view.kind === "search" && searchScopeKey ? (
          <WorkspaceSearchView
            key={searchScopeKey}
            scopeKey={searchScopeKey}
            workspaceName={appStatus.account?.activeWorkspaceName ?? null}
            codexConnected={appStatus.codexConnected}
            onSearch={handleSearchWorkspace}
            onAsk={handleAskMeetings}
            onOpenSource={handleOpenSearchSource}
            onOpenSettings={handleOpenSettings}
          />
        ) : (
          <div className="animate-surface-in flex flex-1 flex-col items-center justify-center p-8 text-center">
            <div className="max-w-md rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-8 py-9 shadow-[var(--shadow-sm)]">
              <div className="mx-auto flex h-12 w-12 items-center justify-center rounded-[12px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] text-[var(--text-primary)] shadow-[var(--shadow-xs)]">
                <Mic className="h-5 w-5" />
              </div>
              <h1 className="mt-4 text-lg font-semibold tracking-[-0.025em] text-[var(--text-primary)]">
                {meetings.length === 0 ? "Nenhuma reunião gravada ainda" : "Selecione uma reunião"}
              </h1>
              <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
                Tudo fica salvo localmente em SQLite e o áudio temporário é descartado
                automaticamente ao encerrar a transcrição.
              </p>
              <div className="mt-4 flex flex-wrap justify-center gap-1.5 text-[11px] text-[var(--text-muted)]">
                <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5">Sem bots</span>
                <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5">
                  SQLite local
                </span>
                <span className="rounded-full bg-[var(--bg-subtle)] px-2.5 py-0.5">
                  Resumo revisável
                </span>
              </div>
              <div className="mt-6">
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
        sttProvider={appStatus.sttProvider}
        deepgramRegion={appStatus.deepgramRegion}
        deepgramDiarize={appStatus.deepgramDiarize}
        hasDeepgramApiKey={appStatus.hasDeepgramApiKey}
        codexConnected={appStatus.codexConnected}
        codexAccountLabel={appStatus.codexAccountLabel}
        account={appStatus.account ?? null}
        workspaces={workspaces}
        theme={theme}
        model={appStatus.model}
        errorMessage={settingsError}
        verifying={verifyingModel}
        onPautaLogin={handlePautaLogin}
        onPautaRegister={handlePautaRegister}
        onPautaLogout={handlePautaLogout}
        onCreateWorkspace={handleCreateWorkspace}
        onSelectWorkspace={handleSelectWorkspace}
        onSyncNow={handleSyncNow}
        onSelectMic={(id) => {
          setSelectedMicId(id);
          void backend.setMicrophone(id).catch((err) => setSettingsError(extractErrorMessage(err)));
        }}
        onModeChange={(next) => {
          setMode(next);
          void backend
            .setTranscriptionMode(next)
            .catch((err) => setSettingsError(extractErrorMessage(err)));
        }}
        onProviderChange={(next) => {
          setSettingsError(null);
          void handleProviderChange(next).catch((err) =>
            setSettingsError(extractErrorMessage(err)),
          );
        }}
        onRegionChange={(next) => {
          setSettingsError(null);
          void handleRegionChange(next).catch((err) => setSettingsError(extractErrorMessage(err)));
        }}
        onDiarizeChange={(next) => {
          setSettingsError(null);
          void handleDiarizeChange(next).catch((err) => setSettingsError(extractErrorMessage(err)));
        }}
        onSaveApiKey={async (key) => {
          setSettingsError(null);
          try {
            await handleSaveApiKey(key);
          } catch (err) {
            setSettingsError(extractErrorMessage(err));
            throw err;
          }
        }}
        onDeleteApiKey={async () => {
          setSettingsError(null);
          try {
            await handleDeleteApiKey();
          } catch (err) {
            setSettingsError(extractErrorMessage(err));
          }
        }}
        onStartCodexLogin={async () => {
          setSettingsError(null);
          try {
            await handleStartCodexLogin();
          } catch (err) {
            setSettingsError(extractErrorMessage(err));
            throw err;
          }
        }}
        onDisconnectCodex={async () => {
          setSettingsError(null);
          try {
            await handleDisconnectCodex();
          } catch (err) {
            setSettingsError(extractErrorMessage(err));
            throw err;
          }
        }}
        onThemeChange={setTheme}
        onVerifyModel={() => {
          void handleVerifyModelFromSettings();
        }}
        onClose={() => setSettingsOpen(false)}
      />
    </div>
  );
}
