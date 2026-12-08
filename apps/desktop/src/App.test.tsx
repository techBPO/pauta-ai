// @vitest-environment jsdom
import "@testing-library/jest-dom/vitest";
import type { AutomationRule, AutomationRun, WorkspaceRole } from "@pauta/shared";
import { act, cleanup, render, screen, waitFor } from "@testing-library/react";
import userEvent from "@testing-library/user-event";
import fc from "fast-check";
import { afterEach, describe, expect, it, vi } from "vitest";
import { App } from "./App.tsx";
import { MeetingQuestionPanel } from "./components/MeetingQuestionPanel.tsx";
import { WorkspaceSearchView } from "./components/WorkspaceSearchView.tsx";
import type {
  ActionItemStatus,
  AppStatus,
  CommandError,
  DesktopBackend,
  DownloadProgress,
  GapEventPayload,
  LevelEventPayload,
  MeetingAnswer,
  MeetingDetailDto,
  MeetingDto,
  ModelInfo,
  PartialEventPayload,
  ReconnectingEventPayload,
  SearchHit,
  SegmentsEventPayload,
  SummaryTemplate,
  SummaryVersion,
} from "./lib/backend.ts";

interface MockControllers {
  emitStatus: (m: MeetingDto) => void;
  emitGap: (p: GapEventPayload) => void;
  emitLevel: (p: LevelEventPayload) => void;
  emitSegments: (p: SegmentsEventPayload) => void;
  emitPartial: (p: PartialEventPayload) => void;
  emitReconnecting: (p: ReconnectingEventPayload) => void;
  emitModelProgress: (p: DownloadProgress) => void;
  emitModelStatus: (m: ModelInfo) => void;
  emitModelError: (e: CommandError) => void;
}

function createMockBackend(
  initialStatus: AppStatus,
  initialMeetings: MeetingDetailDto[] = [],
): { backend: DesktopBackend; controls: MockControllers } {
  const statusListeners: Array<(m: MeetingDto) => void> = [];
  const gapListeners: Array<(p: GapEventPayload) => void> = [];
  const levelListeners: Array<(p: LevelEventPayload) => void> = [];
  const segmentListeners: Array<(p: SegmentsEventPayload) => void> = [];
  const partialListeners: Array<(p: PartialEventPayload) => void> = [];
  const reconnectingListeners: Array<(p: ReconnectingEventPayload) => void> = [];
  const modelProgressListeners: Array<(p: DownloadProgress) => void> = [];
  const modelStatusListeners: Array<(m: ModelInfo) => void> = [];
  const modelErrorListeners: Array<(e: CommandError) => void> = [];

  const state = {
    status: structuredClone(initialStatus),
    meetings: new Map(initialMeetings.map((d) => [d.meeting.id, structuredClone(d)])),
    templates: [
      {
        id: "tpl-technical",
        kind: "technical",
        name: "Técnica",
        instructions: "Foque em decisões técnicas, riscos e próximos passos.",
      },
      {
        id: "tpl-commercial",
        kind: "commercial",
        name: "Comercial",
        instructions: "Foque em necessidades do cliente, objeções e encaminhamentos.",
      },
      {
        id: "tpl-management",
        kind: "management",
        name: "Gestão",
        instructions: "Foque em alinhamento, prazos e bloqueios.",
      },
    ] as SummaryTemplate[],
  };

  const backend: DesktopBackend = {
    getAppStatus: vi.fn(async () => structuredClone(state.status)),
    acceptConsent: vi.fn(async () => {
      state.status.consentAccepted = true;
    }),
    listMicrophones: vi.fn(async () => [
      { id: "mic-brio", name: "Microfone (Logitech Brio 4K)", isDefault: true },
      { id: "mic-jabra", name: "Jabra Evolve2 65", isDefault: false },
    ]),
    measureMicrophoneLevel: vi.fn(async () => ({ rmsDbfs: -24, peakDbfs: -12 })),
    setMicrophone: vi.fn(async (deviceId: string) => {
      state.status.microphoneId = deviceId;
    }),
    setTranscriptionMode: vi.fn(async (mode) => {
      state.status.transcriptionMode = mode;
    }),
    setSttProvider: vi.fn(async (provider) => {
      state.status.sttProvider = provider;
    }),
    setDeepgramRegion: vi.fn(async (region) => {
      state.status.deepgramRegion = region;
    }),
    setDeepgramDiarize: vi.fn(async (enabled) => {
      state.status.deepgramDiarize = enabled;
    }),
    setDeepgramApiKey: vi.fn(async () => {
      state.status.hasDeepgramApiKey = true;
    }),
    deleteDeepgramApiKey: vi.fn(async () => {
      state.status.hasDeepgramApiKey = false;
    }),
    getCodexStatus: vi.fn(async () => ({
      connected: state.status.codexConnected,
      accountLabel: state.status.codexAccountLabel,
      codexAvailable: true,
    })),
    startCodexLogin: vi.fn(async () => {
      state.status.codexConnected = true;
      state.status.codexAccountLabel = "dev@example.com";
      return {
        connected: true,
        accountLabel: "dev@example.com",
        codexAvailable: true,
      };
    }),
    disconnectCodex: vi.fn(async () => {
      state.status.codexConnected = false;
      state.status.codexAccountLabel = null;
    }),
    saveMeetingNotes: vi.fn(async (meetingId: string, content: string) => {
      const detail = state.meetings.get(meetingId);
      if (detail) {
        detail.notes = content;
      }
    }),
    listSummaryTemplates: vi.fn(async () => structuredClone(state.templates)),
    saveCustomTemplate: vi.fn(async (id: string | null, name: string, instructions: string) => {
      const tpl: SummaryTemplate = {
        id: id ?? "tpl-custom-1",
        kind: "custom",
        name,
        instructions,
      };
      const idx = state.templates.findIndex((t) => t.id === tpl.id);
      if (idx >= 0) state.templates[idx] = tpl;
      else state.templates.push(tpl);
      return structuredClone(tpl);
    }),
    generateMeetingSummary: vi.fn(async (meetingId: string, templateId: string) => {
      const detail = state.meetings.get(meetingId);
      if (!detail) throw { code: "not_found", message: "reunião não encontrada" };
      const segId = detail.segments[0]?.id ?? "seg-1";
      const version: SummaryVersion = {
        id: "sum-1",
        meetingId,
        templateId,
        summary: "Resumo estruturado gerado via Codex.",
        decisions: [
          {
            id: "dec-1",
            text: "Manter SQLite local como fonte de verdade.",
            segmentIds: [segId],
            status: "pending_review",
          },
        ],
        actionItems: [
          {
            id: "act-1",
            title: "Publicar checklist de release",
            assignee: null,
            dueDate: null,
            segmentIds: [segId],
            status: "pending_review",
          },
        ],
        openQuestions: ["Definir janela de rollout?"],
        topics: ["Arquitetura", "Release"],
        createdAt: "2026-12-06T15:00:00Z",
      };
      detail.latestSummary = version;
      detail.meeting.status = "ready";
      detail.meeting.failedStage = null;
      return structuredClone(version);
    }),
    updateActionItem: vi.fn(
      async (
        id: string,
        title: string,
        assignee: string | null,
        dueDate: string | null,
        status: ActionItemStatus,
      ) => {
        for (const detail of state.meetings.values()) {
          if (!detail.latestSummary) continue;
          detail.latestSummary.actionItems = detail.latestSummary.actionItems.map((item) =>
            item.id === id ? { ...item, title, assignee, dueDate, status } : item,
          );
        }
      },
    ),
    updateDecisionStatus: vi.fn(async (id: string, status: ActionItemStatus) => {
      for (const detail of state.meetings.values()) {
        if (!detail.latestSummary) continue;
        detail.latestSummary.decisions = detail.latestSummary.decisions.map((dec) =>
          dec.id === id ? { ...dec, status } : dec,
        );
      }
    }),
    getModelStatus: vi.fn(async () => structuredClone(state.status.model)),
    verifyModel: vi.fn(async () => structuredClone(state.status.model)),
    startModelDownload: vi.fn(async () => {
      state.status.model.downloading = true;
      return structuredClone(state.status.model);
    }),
    cancelModelDownload: vi.fn(async () => {
      state.status.model.downloading = false;
    }),
    startRecording: vi.fn(async (req) => {
      const m: MeetingDto = {
        id: "m-live-1",
        title: req.title?.trim() || "Reunião sem título",
        status: "recording",
        failedStage: null,
        mode: req.mode ?? "live",
        sttProvider: req.sttProvider ?? state.status.sttProvider,
        billableDurationMs: 0,
        startedAt: "2026-12-06T14:00:00Z",
        endedAt: null,
        durationMs: 0,
        interrupted: false,
        gapCount: 0,
        segmentCount: 0,
      };
      state.meetings.set(m.id, {
        meeting: m,
        segments: [],
        gaps: [],
        notes: "",
        latestSummary: null,
      });
      state.status.activeMeetingId = m.id;
      return m;
    }),
    pauseRecording: vi.fn(async () => {
      const id = state.status.activeMeetingId ?? "m-live-1";
      const detail = state.meetings.get(id);
      if (!detail) throw new Error("not found");
      detail.meeting.status = "paused";
      return structuredClone(detail.meeting);
    }),
    resumeRecording: vi.fn(async () => {
      const id = state.status.activeMeetingId ?? "m-live-1";
      const detail = state.meetings.get(id);
      if (!detail) throw new Error("not found");
      detail.meeting.status = "recording";
      return structuredClone(detail.meeting);
    }),
    recordingElapsedMs: vi.fn(async () => 862_000),
    stopRecording: vi.fn(async () => {
      const id = state.status.activeMeetingId ?? "m-live-1";
      const detail = state.meetings.get(id);
      if (!detail) throw new Error("not found");
      detail.meeting.status = "finalizing";
      return structuredClone(detail.meeting);
    }),
    retryMeeting: vi.fn(async (id: string) => {
      const detail = state.meetings.get(id);
      if (!detail) throw new Error("not found");
      detail.meeting.status = "recording";
      detail.meeting.failedStage = null;
      return structuredClone(detail.meeting);
    }),
    listMeetings: vi.fn(async () =>
      Array.from(state.meetings.values()).map((d) => structuredClone(d.meeting)),
    ),
    getMeeting: vi.fn(async (id: string) => {
      const detail = state.meetings.get(id);
      if (!detail) throw new Error("not found");
      return structuredClone(detail);
    }),
    renameMeeting: vi.fn(async (id: string, title: string) => {
      const detail = state.meetings.get(id);
      if (!detail) throw new Error("not found");
      detail.meeting.title = title;
      return structuredClone(detail.meeting);
    }),
    deleteMeeting: vi.fn(async (id: string) => state.meetings.delete(id)),
    focusMain: vi.fn(async () => {}),
    onMeetingStatus: vi.fn(async (cb) => {
      statusListeners.push(cb);
      return () => {};
    }),
    onCaptureGap: vi.fn(async (cb) => {
      gapListeners.push(cb);
      return () => {};
    }),
    onCaptureLevel: vi.fn(async (cb) => {
      levelListeners.push(cb);
      return () => {};
    }),
    onTranscriptSegments: vi.fn(async (cb) => {
      segmentListeners.push(cb);
      return () => {};
    }),
    onTranscriptPartial: vi.fn(async (cb) => {
      partialListeners.push(cb);
      return () => {};
    }),
    onSttReconnecting: vi.fn(async (cb) => {
      reconnectingListeners.push(cb);
      return () => {};
    }),
    onModelProgress: vi.fn(async (cb) => {
      modelProgressListeners.push(cb);
      return () => {};
    }),
    onModelStatus: vi.fn(async (cb) => {
      modelStatusListeners.push(cb);
      return () => {};
    }),
    onModelError: vi.fn(async (cb) => {
      modelErrorListeners.push(cb);
      return () => {};
    }),
  };

  return {
    backend,
    controls: {
      emitStatus: (m) => {
        for (const cb of statusListeners) cb(m);
      },
      emitGap: (p) => {
        for (const cb of gapListeners) cb(p);
      },
      emitLevel: (p) => {
        for (const cb of levelListeners) cb(p);
      },
      emitSegments: (p) => {
        for (const cb of segmentListeners) cb(p);
      },
      emitPartial: (p) => {
        for (const cb of partialListeners) cb(p);
      },
      emitReconnecting: (p) => {
        for (const cb of reconnectingListeners) cb(p);
      },
      emitModelProgress: (p) => {
        for (const cb of modelProgressListeners) cb(p);
      },
      emitModelStatus: (m) => {
        state.status.model = m;
        for (const cb of modelStatusListeners) cb(m);
      },
      emitModelError: (e) => {
        for (const cb of modelErrorListeners) cb(e);
      },
    },
  };
}

const READY_STATUS: AppStatus = {
  consentAccepted: true,
  microphoneId: "mic-brio",
  transcriptionMode: "live",
  sttProvider: "local_whisper",
  deepgramRegion: "us",
  deepgramDiarize: false,
  hasDeepgramApiKey: false,
  codexConnected: false,
  codexAccountLabel: null,
  model: {
    name: "small",
    status: "ready",
    approxSizeBytes: 487_601_967,
    path: "C:\\Users\\demo\\AppData\\Local\\Pauta\\models\\ggml-small.bin",
    downloading: false,
    engineAvailable: true,
  },
  activeMeetingId: null,
};

afterEach(() => {
  cleanup();
  window.location.hash = "";
  window.localStorage.clear();
  vi.restoreAllMocks();
});

describe("Pauta Desktop UI (Spec 002)", () => {
  it("bloqueia avanço no onboarding sem consentimento e bloqueia conclusão com checksum inválido", async () => {
    const user = userEvent.setup();
    const { backend, controls } = createMockBackend({
      ...READY_STATUS,
      consentAccepted: false,
      model: { ...READY_STATUS.model, status: "not_installed" },
    });

    render(<App backend={backend} />);

    const nextBtn = await screen.findByRole("button", { name: /Avançar/i });
    expect(nextBtn).toBeDisabled();

    await user.click(screen.getByRole("checkbox"));
    expect(nextBtn).toBeEnabled();
    await user.click(nextBtn);

    // Passo 2: Microfone
    await screen.findByText(/Passo 2 de 3/i);
    await user.click(screen.getByRole("button", { name: /Avançar/i }));

    // Passo 3: Modelo small
    await screen.findByText(/Passo 3 de 3/i);
    const finishBtn = screen.getByRole("button", { name: /Concluir/i });
    expect(finishBtn).toBeDisabled();

    await user.click(screen.getByRole("button", { name: /Baixar modelo small/i }));
    act(() => {
      controls.emitModelError({
        code: "checksum_mismatch",
        message: "o arquivo do modelo está corrompido (SHA-256 não confere) e foi descartado",
      });
    });

    expect(await screen.findByText(/SHA-256 não confere/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /Tentar novamente/i })).toBeInTheDocument();
    expect(finishBtn).toBeDisabled();
  });

  it("INV-03 e INV-12: toda lacuna emitida aparece no banner e na linha do tempo sem logar transcrição", async () => {
    const user = userEvent.setup();
    const consoleSpy = vi.spyOn(console, "log").mockImplementation(() => {});
    const { backend, controls } = createMockBackend(READY_STATUS);

    render(<App backend={backend} />);

    await user.click(await screen.findByRole("button", { name: /Nova reunião/i }));
    await user.click(screen.getByRole("button", { name: /Iniciar gravação/i }));

    await screen.findByRole("button", { name: /Encerrar/i });

    act(() => {
      controls.emitSegments({
        meetingId: "m-live-1",
        segments: [
          {
            id: "seg-1",
            startMs: 12_000,
            endMs: 15_000,
            text: "Informacao confidencial da reuniao",
            source: "microphone",
            final: true,
          },
        ],
      });
      controls.emitGap({
        meetingId: "m-live-1",
        gap: {
          id: "gap-1",
          meetingId: "m-live-1",
          kind: "device_change",
          source: "system",
          startMs: 16_000,
          durationMs: 120,
          reason: "saída alterada para fone Bluetooth",
        },
      });
    });

    expect(await screen.findByText("Informacao confidencial da reuniao")).toBeInTheDocument();
    expect(screen.getByRole("alert")).toHaveTextContent(/120 ms/i);
    expect(screen.getByTestId("inline-gap-gap-1")).toHaveTextContent(
      /saída alterada para fone Bluetooth/i,
    );

    // INV-12: nenhum texto transcrito no console
    for (const call of consoleSpy.mock.calls) {
      expect(call.join(" ")).not.toContain("Informacao confidencial da reuniao");
    }
  });

  it("recupera reunião persistida após reinício, permite copiar e excluir com confirmação", async () => {
    const user = userEvent.setup();
    const savedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-saved-1",
        title: "Revisão de arquitetura — Q4",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        startedAt: "2026-12-05T13:30:00Z",
        endedAt: "2026-12-05T14:08:00Z",
        durationMs: 2_280_000,
        interrupted: false,
        gapCount: 1,
        segmentCount: 1,
      },
      segments: [
        {
          id: "s-1",
          startMs: 60_000,
          endMs: 65_000,
          text: "Tudo salvo no SQLite local.",
          source: "system",
          final: true,
        },
      ],
      gaps: [
        {
          id: "g-1",
          meetingId: "m-saved-1",
          kind: "discontinuity",
          source: "microphone",
          startMs: 120_000,
          durationMs: 85,
          reason: "descontinuidade",
        },
      ],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend(READY_STATUS, [savedMeeting]);
    render(<App backend={backend} />);

    await user.click(await screen.findByText("Revisão de arquitetura — Q4"));
    expect(await screen.findByText("Tudo salvo no SQLite local.")).toBeInTheDocument();
    expect(screen.getByText(/1 lacuna registrada/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Excluir/i }));
    await user.click(screen.getByRole("button", { name: /Confirmar exclusão/i }));

    await waitFor(() => {
      expect(backend.deleteMeeting).toHaveBeenCalledWith("m-saved-1");
    });
  });

  it("renderiza a pill flutuante na rota #/pill e sinaliza lacunas (INV-03)", async () => {
    window.location.hash = "#/pill";
    const { backend, controls } = createMockBackend({
      ...READY_STATUS,
      activeMeetingId: "m-live-1",
    });

    render(<App backend={backend} />);
    await screen.findByText(/14:22/);

    act(() => {
      controls.emitGap({
        meetingId: "m-live-1",
        gap: {
          id: "gap-pill-1",
          meetingId: "m-live-1",
          kind: "stream_drop",
          source: "system",
          startMs: 5000,
          durationMs: 210,
          reason: "queda momentânea",
        },
      });
    });

    expect(await screen.findByText(/Lacuna/i)).toBeInTheDocument();
  });

  it("restaura sessão ativa e lacunas ao reabrir a janela principal e a pill em estado pausado", async () => {
    const pausedDetail: MeetingDetailDto = {
      meeting: {
        id: "m-active-paused",
        title: "Sessão em andamento",
        status: "paused",
        failedStage: null,
        mode: "live",
        startedAt: "2026-12-06T12:00:00Z",
        endedAt: null,
        durationMs: 300_000,
        interrupted: false,
        gapCount: 1,
        segmentCount: 1,
      },
      segments: [
        {
          id: "seg-prev",
          startMs: 10_000,
          endMs: 14_000,
          text: "Segmento já salvo antes de reabrir.",
          source: "microphone",
          final: true,
        },
      ],
      gaps: [
        {
          id: "gap-prev",
          meetingId: "m-active-paused",
          kind: "device_change",
          source: "system",
          startMs: 20_000,
          durationMs: 140,
          reason: "fone reconectado",
        },
      ],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend({ ...READY_STATUS, activeMeetingId: "m-active-paused" }, [
      pausedDetail,
    ]);

    // 1) Janela principal restaura captura ativa + segmentos + lacunas
    render(<App backend={backend} />);
    expect(await screen.findByText("Segmento já salvo antes de reabrir.")).toBeInTheDocument();
    expect(screen.getByTestId("inline-gap-gap-prev")).toHaveTextContent(/fone reconectado/i);
    expect(screen.getByRole("button", { name: /Retomar/i })).toBeInTheDocument();

    // 2) Pill hidrata status Pausada e badge Lacuna imediatamente
    cleanup();
    window.location.hash = "#/pill";
    render(<App backend={backend} />);
    expect(await screen.findByText(/Pausada/i)).toBeInTheDocument();
    expect(screen.getByText(/Lacuna/i)).toBeInTheDocument();
  });

  it("exibe erros ao falhar rename ou cópia, reverte título e não confirma cópia", async () => {
    const user = userEvent.setup();
    const savedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-err-1",
        title: "Título original",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        startedAt: "2026-12-05T13:30:00Z",
        endedAt: "2026-12-05T14:00:00Z",
        durationMs: 1_800_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
      },
      segments: [
        {
          id: "s-1",
          startMs: 1000,
          endMs: 3000,
          text: "Texto da reunião",
          source: "microphone",
          final: true,
        },
      ],
      gaps: [],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend(READY_STATUS, [savedMeeting]);
    backend.renameMeeting = vi.fn(async () => {
      throw { code: "sqlite_error", message: "falha ao renomear no banco" };
    });

    Object.defineProperty(navigator, "clipboard", {
      configurable: true,
      value: {
        writeText: vi.fn(async () => {
          throw new Error("clipboard bloqueado");
        }),
      },
    });

    render(<App backend={backend} />);
    await user.click(await screen.findByText("Título original"));

    const titleInput = await screen.findByLabelText("Título da reunião");
    await user.clear(titleInput);
    await user.type(titleInput, "Novo título");
    titleInput.blur();

    expect(await screen.findByRole("alert")).toHaveTextContent(/falha ao renomear no banco/i);
    expect(titleInput).toHaveValue("Título original");

    await user.click(screen.getByRole("button", { name: /Copiar transcrição/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/clipboard bloqueado/i);
    expect(screen.queryByText(/^Copiado$/i)).not.toBeInTheDocument();
  });

  it("acompanha mudanças dinâmicas de tema do Windows quando preferência é system", async () => {
    let matches = false;
    let changeHandler: (() => void) | null = null;
    vi.stubGlobal(
      "matchMedia",
      vi.fn(() => ({
        get matches() {
          return matches;
        },
        addEventListener: (_ev: string, fn: () => void) => {
          changeHandler = fn;
        },
        removeEventListener: () => {
          changeHandler = null;
        },
      })),
    );

    const { backend } = createMockBackend(READY_STATUS);
    render(<App backend={backend} />);
    await screen.findByRole("button", { name: /Nova reunião/i });

    expect(document.documentElement.classList.contains("dark")).toBe(false);
    matches = true;
    act(() => {
      changeHandler?.();
    });
    expect(document.documentElement.classList.contains("dark")).toBe(true);
    vi.unstubAllGlobals();
  });

  it("não desvia a captura ativa se outra reunião concluir durante startRecording e exibe erro da pill", async () => {
    const user = userEvent.setup();
    const { backend, controls } = createMockBackend(READY_STATUS);

    let resolveStart: ((m: MeetingDto) => void) | null = null;
    backend.startRecording = vi.fn(
      () =>
        new Promise<MeetingDto>((resolve) => {
          resolveStart = resolve;
        }),
    );

    render(<App backend={backend} />);
    await user.click(await screen.findByRole("button", { name: /Nova reunião/i }));
    await user.click(screen.getByRole("button", { name: /Iniciar gravação/i }));

    // Outra reunião finaliza em segundo plano enquanto startRecording ainda aguarda
    act(() => {
      controls.emitStatus({
        id: "m-old-bg",
        title: "Reunião antiga",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        startedAt: "2026-12-06T10:00:00Z",
        endedAt: "2026-12-06T10:30:00Z",
        durationMs: 1_800_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 3,
      });
    });

    // Agora startRecording resolve com a nova reunião
    const newMeeting: MeetingDto = {
      id: "m-new-live",
      title: "Nova gravação real",
      status: "recording",
      failedStage: null,
      mode: "live",
      startedAt: "2026-12-06T12:00:00Z",
      endedAt: null,
      durationMs: 0,
      interrupted: false,
      gapCount: 0,
      segmentCount: 0,
    };
    backend.getMeeting = vi.fn(async () => ({
      meeting: newMeeting,
      segments: [],
      gaps: [],
      notes: "",
      latestSummary: null,
    }));

    act(() => {
      resolveStart?.(newMeeting);
    });

    // Continua na tela de captura da reunião nova, sem abrir detalhe da antiga
    expect(await screen.findByRole("button", { name: /^Encerrar$/i })).toBeInTheDocument();
    expect(screen.getByText("Nova gravação real")).toBeInTheDocument();

    // Pill exibe alerta quando getMeeting falha na hidratação
    cleanup();
    window.location.hash = "#/pill";
    const pillMock = createMockBackend({ ...READY_STATUS, activeMeetingId: "m-err-pill" });
    pillMock.backend.getMeeting = vi.fn(async () => {
      throw { code: "sqlite_error", message: "erro ao ler sessão" };
    });
    render(<App backend={pillMock.backend} />);
    expect(await screen.findByRole("alert")).toHaveTextContent(/Erro/i);
  });

  it("Spec 003: permite escolher Deepgram no onboarding, bloqueia sem API key e conclui após salvar chave", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend({
      ...READY_STATUS,
      consentAccepted: true,
      model: { ...READY_STATUS.model, status: "not_installed" },
    });

    render(<App backend={backend} />);

    // Vai direto para Passo 3 pois consentimento já foi aceito
    expect(await screen.findByText(/Motor de transcrição/i)).toBeInTheDocument();
    await user.click(screen.getByRole("button", { name: /Nuvem \(Deepgram Nova-3\)/i }));
    expect(backend.setSttProvider).toHaveBeenCalledWith("deepgram");

    // Exibe aviso de privacidade e bloqueia conclusão sem API key
    expect(screen.getByText(/mip_opt_out=true/i)).toBeInTheDocument();
    expect(screen.getByRole("button", { name: /^Concluir$/i })).toBeDisabled();

    // Seleciona UE, ativa diarização e salva chave (nunca reexibe o segredo no DOM)
    await user.click(screen.getByRole("button", { name: /^UE$/i }));
    expect(backend.setDeepgramRegion).toHaveBeenCalledWith("eu");
    await user.click(screen.getByRole("checkbox", { name: /Diarização/i }));
    expect(backend.setDeepgramDiarize).toHaveBeenCalledWith(true);

    const secret = "dg_onboarding_secret_key_xyz";
    await user.type(screen.getByLabelText(/API key da Deepgram/i), secret);
    await user.click(screen.getByRole("button", { name: /Salvar chave/i }));

    expect(backend.setDeepgramApiKey).toHaveBeenCalledWith(secret);
    expect(await screen.findByText(/Chave salva no cofre do Windows/i)).toBeInTheDocument();
    expect(document.body.textContent).not.toContain(secret);

    const finishBtn = screen.getByRole("button", { name: /^Concluir$/i });
    expect(finishBtn).toBeEnabled();
    await user.click(finishBtn);

    expect(await screen.findByText(/Nenhuma reunião gravada ainda/i)).toBeInTheDocument();
  });

  it("Spec 003: Ajustes troca provedor, bloqueia gravação Deepgram sem chave e mantém local isolado (INV-04)", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(READY_STATUS);

    render(<App backend={backend} />);
    await screen.findByText(/Nenhuma reunião gravada ainda/i);

    // Abre Ajustes e troca para Deepgram sem API key
    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    await user.click(screen.getByRole("button", { name: /Nuvem \(Deepgram Nova-3\)/i }));
    expect(backend.setSttProvider).toHaveBeenCalledWith("deepgram");
    await user.click(screen.getByRole("button", { name: /^Fechar$/i }));

    // Ao abrir Nova reunião sem chave cadastrada, o botão Iniciar gravação fica bloqueado
    await user.click(screen.getByRole("button", { name: /Iniciar primeira reunião/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/Cadastre uma API key da Deepgram/i);
    expect(screen.getByRole("button", { name: /Iniciar gravação/i })).toBeDisabled();

    // Volta para Local nos Ajustes e grava — garante sttProvider === "local_whisper" (INV-04)
    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    await user.click(screen.getByRole("button", { name: /Local \(Whisper small\)/i }));
    await user.click(screen.getByRole("button", { name: /^Fechar$/i }));

    const startBtn = screen.getByRole("button", { name: /Iniciar gravação/i });
    expect(startBtn).toBeEnabled();
    await user.click(startBtn);
    expect(backend.startRecording).toHaveBeenCalledWith(
      expect.objectContaining({ sttProvider: "local_whisper" }),
    );
  });

  it("Spec 003: exibe parciais em tempo real, speakerId, reconexão, network_drop (INV-03) e duração faturável", async () => {
    const user = userEvent.setup();
    const { backend, controls } = createMockBackend({
      ...READY_STATUS,
      sttProvider: "deepgram",
      deepgramDiarize: true,
      hasDeepgramApiKey: true,
    });

    render(<App backend={backend} />);
    await screen.findByText(/Nenhuma reunião gravada ainda/i);

    await user.click(screen.getByRole("button", { name: /Iniciar primeira reunião/i }));
    await user.click(screen.getByRole("button", { name: /Iniciar gravação/i }));
    expect(await screen.findByRole("button", { name: /^Encerrar$/i })).toBeInTheDocument();
    expect(screen.getByText(/^Deepgram$/i)).toBeInTheDocument();

    // Emite parcial em tempo real (itálico) e aviso de reconexão
    act(() => {
      controls.emitPartial({
        meetingId: "m-live-1",
        segment: {
          id: "partial-1",
          startMs: 1_000,
          endMs: 1_400,
          text: "Texto parcial ao vivo",
          source: "system",
          final: false,
        },
      });
      controls.emitReconnecting({ meetingId: "m-live-1", reconnecting: true });
    });

    expect(await screen.findByText("Texto parcial ao vivo")).toBeInTheDocument();
    expect(screen.getByRole("status")).toHaveTextContent(/Reconectando à Deepgram/i);

    // Emite final com speakerId (substituindo o parcial) e lacuna network_drop (INV-03)
    const finalSeg = {
      id: "seg-final-1",
      startMs: 1_000,
      endMs: 2_000,
      text: "Texto final confirmado",
      source: "system" as const,
      final: true,
      speakerId: "Falante 1",
    };
    const netGap = {
      id: "gap-net-ui-1",
      meetingId: "m-live-1",
      kind: "network_drop" as const,
      source: "system" as const,
      startMs: 3_000,
      durationMs: 1_200,
      reason: "reconnect_buffer_overflow",
    };
    act(() => {
      controls.emitReconnecting({ meetingId: "m-live-1", reconnecting: false });
      controls.emitSegments({ meetingId: "m-live-1", segments: [finalSeg] });
      controls.emitGap({ meetingId: "m-live-1", gap: netGap });
    });

    expect(await screen.findByText("Texto final confirmado")).toBeInTheDocument();
    expect(screen.queryByText("Texto parcial ao vivo")).not.toBeInTheDocument();
    expect(screen.getByText(/Remoto · Falante 1/i)).toBeInTheDocument();
    expect(screen.getByTestId("inline-gap-gap-net-ui-1")).toHaveTextContent(/queda de rede/i);

    // Finaliza reunião e verifica duração faturável no Detalhe
    const transcribedMeeting: MeetingDto = {
      id: "m-live-1",
      title: "Reunião Deepgram",
      status: "transcribed",
      failedStage: null,
      mode: "live",
      sttProvider: "deepgram",
      billableDurationMs: 120_000,
      startedAt: "2026-12-06T14:00:00Z",
      endedAt: "2026-12-06T14:01:00Z",
      durationMs: 60_000,
      interrupted: false,
      gapCount: 1,
      segmentCount: 1,
    };
    backend.getMeeting = vi.fn(async () => ({
      meeting: transcribedMeeting,
      segments: [finalSeg],
      gaps: [netGap],
      notes: "",
      latestSummary: null,
    }));

    act(() => {
      controls.emitStatus(transcribedMeeting);
    });

    expect(await screen.findByText(/Duração faturável: 02:00/i)).toBeInTheDocument();
    expect(screen.getByText(/Deepgram Nova-3/i)).toBeInTheDocument();

    // Regressão: eventos tardios de partial/reconnecting da reunião já concluída são ignorados
    act(() => {
      controls.emitPartial({
        meetingId: "m-live-1",
        segment: {
          id: "partial-late",
          startMs: 5_000,
          endMs: 5_500,
          text: "Parcial tardio proibido",
          source: "system",
          final: false,
        },
      });
      controls.emitReconnecting({ meetingId: "m-live-1", reconnecting: true });
    });
    expect(screen.queryByText("Parcial tardio proibido")).not.toBeInTheDocument();
    expect(screen.queryByText(/Reconectando à Deepgram/i)).not.toBeInTheDocument();
  });

  it("Spec 003 regressão: captura erro de região/diarização no onboarding, desabilita Concluir durante troca e preserva input se falhar salvar chave", async () => {
    const user = userEvent.setup();
    let resolveProviderSwitch: (() => void) | null = null;
    const { backend } = createMockBackend({
      ...READY_STATUS,
      consentAccepted: true,
      sttProvider: "local_whisper",
      model: { ...READY_STATUS.model, status: "ready" },
    });
    // Força onboarding visível com modelo ready mas sem consentimento inicial
    const mock2 = createMockBackend({
      ...READY_STATUS,
      consentAccepted: false,
      model: { ...READY_STATUS.model, status: "ready" },
    });
    mock2.backend.setSttProvider = vi.fn(
      () =>
        new Promise<void>((resolve) => {
          resolveProviderSwitch = resolve;
        }),
    );
    mock2.backend.setDeepgramRegion = vi.fn(async () => {
      throw { code: "sqlite_error", message: "falha ao salvar região" };
    });

    render(<App backend={mock2.backend} />);
    await user.click(await screen.findByRole("checkbox"));
    await user.click(screen.getByRole("button", { name: /^Avançar$/i }));
    await user.click(await screen.findByRole("button", { name: /^Avançar$/i }));

    // Modelo local está pronto -> Concluir começa habilitado
    expect(screen.getByRole("button", { name: /^Concluir$/i })).toBeEnabled();

    // Inicia troca para Deepgram: enquanto pendente, Concluir deve ficar desabilitado
    await user.click(screen.getByRole("button", { name: /Nuvem \(Deepgram Nova-3\)/i }));
    expect(screen.getByRole("button", { name: /^Concluir$/i })).toBeDisabled();

    act(() => {
      resolveProviderSwitch?.();
    });
    expect(await screen.findByText(/mip_opt_out=true/i)).toBeInTheDocument();

    // Falha ao trocar região exibe alerta sem rejeição não tratada
    await user.click(screen.getByRole("button", { name: /^UE$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/falha ao salvar região/i);

    // Nos Ajustes: se falhar salvar chave, preserva o input para não perder o texto digitado
    cleanup();
    backend.setDeepgramApiKey = vi.fn(async () => {
      throw { code: "vault_unavailable", message: "cofre indisponível" };
    });
    render(<App backend={backend} />);
    await screen.findByText(/Nenhuma reunião gravada ainda/i);
    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    await user.click(screen.getByRole("button", { name: /Nuvem \(Deepgram Nova-3\)/i }));
    const input = screen.getByLabelText(/API key da Deepgram/i);
    await user.type(input, "dg_retry_key");
    await user.click(screen.getByRole("button", { name: /Salvar chave/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/cofre indisponível/i);
    expect(input).toHaveValue("dg_retry_key");
  });
});

describe("Pauta Desktop UI (Spec 004 — Codex App Server)", () => {
  it("atende diretrizes SIWC OSS nos Ajustes: Continue with ChatGPT, aviso após primeiro login, badge e Manage usage", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(READY_STATUS);

    render(<App backend={backend} />);
    await screen.findByText(/Nenhuma reunião gravada ainda/i);

    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    // Antes do login não exibe aviso de uso do plano
    expect(screen.queryByText(/You're using your ChatGPT plan/i)).not.toBeInTheDocument();
    expect(screen.getByText(/nunca áudio/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Continue with ChatGPT/i }));
    expect(backend.startCodexLogin).toHaveBeenCalledTimes(1);

    // Após o primeiro login exibe o aviso uma única vez com opção de dispensar + badge + Manage usage
    expect(await screen.findByText(/You're using your ChatGPT plan/i)).toBeInTheDocument();
    expect(screen.getByText(/Using ChatGPT plan/i)).toBeInTheDocument();
    const manageLink = screen.getByRole("link", { name: /Manage usage/i });
    expect(manageLink).toHaveAttribute("href", "https://chatgpt.com/#settings/Account");

    await user.click(screen.getByRole("button", { name: /^Entendi$/i }));
    expect(screen.queryByText(/You're using your ChatGPT plan/i)).not.toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Desconectar/i }));
    expect(backend.disconnectCodex).toHaveBeenCalledTimes(1);
    expect(
      await screen.findByRole("button", { name: /Continue with ChatGPT/i }),
    ).toBeInTheDocument();
  });

  it("INV-04: bloqueia geração sem conexão Codex e nunca envia transcrição automaticamente", async () => {
    const user = userEvent.setup();
    const savedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-inv04",
        title: "Daily sem Codex",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T12:00:00Z",
        endedAt: "2026-12-06T12:15:00Z",
        durationMs: 900_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
      },
      segments: [
        {
          id: "seg-local-1",
          source: "microphone",
          startMs: 1_000,
          endMs: 4_000,
          text: "Texto confidencial que fica só no dispositivo.",
          final: true,
        },
      ],
      gaps: [],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend(READY_STATUS, [savedMeeting]);
    render(<App backend={backend} />);

    await user.click(await screen.findByText("Daily sem Codex"));
    expect(await screen.findByText(/Nenhuma transcrição sai do dispositivo/i)).toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Gerar resumo$/i })).not.toBeInTheDocument();
    expect(backend.generateMeetingSummary).not.toHaveBeenCalled();

    // Atalho leva direto aos Ajustes
    await user.click(screen.getByRole("button", { name: /Conectar ChatGPT nos Ajustes/i }));
    expect(await screen.findByRole("dialog")).toBeInTheDocument();
  });

  it("salva anotações manuais, gera resumo com revisão de decisões/tarefas e destaca evidência clicada (INV-05)", async () => {
    const user = userEvent.setup();
    const savedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-codex-1",
        title: "Planejamento Q1",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T14:00:00Z",
        endedAt: "2026-12-06T14:30:00Z",
        durationMs: 1_800_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
      },
      segments: [
        {
          id: "seg-ev-1",
          source: "microphone",
          startMs: 5_000,
          endMs: 12_000,
          text: "Vamos manter o SQLite local e publicar o checklist de release.",
          final: true,
        },
      ],
      gaps: [],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend(
      { ...READY_STATUS, codexConnected: true, codexAccountLabel: "dev@example.com" },
      [savedMeeting],
    );
    render(<App backend={backend} />);

    await user.click(await screen.findByText("Planejamento Q1"));

    // Notas manuais salvas ao sair do campo
    const notesField = await screen.findByLabelText(/Anotações manuais/i);
    await user.type(notesField, "Prioridade alta no Q1");
    await user.tab();
    await waitFor(() =>
      expect(backend.saveMeetingNotes).toHaveBeenCalledWith("m-codex-1", "Prioridade alta no Q1"),
    );

    // Seleciona template Comercial e gera resumo explicitamente
    await user.selectOptions(screen.getByLabelText(/Template de resumo/i), "tpl-commercial");
    await user.click(screen.getByRole("button", { name: /^Gerar resumo$/i }));

    expect(backend.generateMeetingSummary).toHaveBeenCalledWith("m-codex-1", "tpl-commercial");
    expect(await screen.findByText("Resumo estruturado gerado via Codex.")).toBeInTheDocument();
    // INV-05: campos ausentes ficam explícitos como não definidos (nunca inventados)
    expect(
      screen.getByText(/Responsável: Não definido · Prazo: Não definido/i),
    ).toBeInTheDocument();

    // Clique em evidência mostra timestamp limpo (00:05) em vez de UUID e destaca o segmento na transcrição
    const evidenceButtons = screen.getAllByRole("button", {
      name: /Evidência 00:05 \(seg-ev-1\)/i,
    });
    const firstEvidence = evidenceButtons[0];
    if (!firstEvidence) throw new Error("botão de evidência não encontrado");
    expect(firstEvidence).toHaveTextContent("00:05");
    expect(firstEvidence).not.toHaveTextContent("seg-ev-1");

    // Recolher a coluna de transcrição e clicar na evidência deve reabrir, destacar e rolar até o segmento
    const scrollIntoViewMock = vi.fn();
    const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
    try {
      await user.click(screen.getByRole("button", { name: /^Transcrição/i }));
      expect(screen.queryByLabelText(/Buscar na transcrição/i)).not.toBeInTheDocument();
      await user.click(firstEvidence);
      expect(screen.getByLabelText(/Buscar na transcrição/i)).toBeInTheDocument();
      const segNode = document.querySelector('[data-segment-id="seg-ev-1"]');
      expect(segNode).toHaveAttribute("data-highlighted", "true");
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
      expect(screen.getByTestId("highlight-flash-seg-ev-1")).toHaveAttribute(
        "data-highlight-nonce",
        "1",
      );

      // Clicar novamente na mesma evidência deve repetir o scroll e reiniciar o flash
      await user.click(firstEvidence);
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(2);
      expect(screen.getByTestId("highlight-flash-seg-ev-1")).toHaveAttribute(
        "data-highlight-nonce",
        "2",
      );
    } finally {
      HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
    }

    // Confirmar tarefa e descartar decisão
    const confirmButtons = screen.getAllByRole("button", { name: /^Confirmar$/i });
    const taskConfirm = confirmButtons[1];
    if (!taskConfirm) throw new Error("botão confirmar tarefa não encontrado");
    await user.click(taskConfirm);
    expect(backend.updateActionItem).toHaveBeenCalledWith(
      "act-1",
      "Publicar checklist de release",
      null,
      null,
      "confirmed",
    );

    const dismissButtons = screen.getAllByRole("button", { name: /^Descartar$/i });
    const decisionDismiss = dismissButtons[0];
    if (!decisionDismiss) throw new Error("botão descartar decisão não encontrado");
    await user.click(decisionDismiss);
    expect(backend.updateDecisionStatus).toHaveBeenCalledWith("dec-1", "dismissed");
  });

  it("preserva 100% da transcrição e exibe banner claro em erro 429 de cota do ChatGPT", async () => {
    const user = userEvent.setup();
    const savedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-429",
        title: "Retrospectiva",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T15:00:00Z",
        endedAt: "2026-12-06T15:20:00Z",
        durationMs: 1_200_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
      },
      segments: [
        {
          id: "seg-keep-1",
          source: "system",
          startMs: 2_000,
          endMs: 8_000,
          text: "Transcrição intacta mesmo com erro 429.",
          final: true,
        },
      ],
      gaps: [],
      notes: "Nota preservada",
      latestSummary: null,
    };

    const { backend } = createMockBackend(
      { ...READY_STATUS, codexConnected: true, codexAccountLabel: "dev@example.com" },
      [savedMeeting],
    );
    backend.generateMeetingSummary = vi.fn(async () => {
      throw {
        code: "subscription_sharing_usage_limit_exceeded",
        message: "limite de uso da assinatura ChatGPT atingido (429)",
      };
    });

    render(<App backend={backend} />);
    await user.click(await screen.findByText("Retrospectiva"));
    await user.click(await screen.findByRole("button", { name: /^Gerar resumo$/i }));

    const alert = await screen.findByRole("alert");
    expect(alert).toHaveTextContent(/Limite de uso do ChatGPT atingido \(429\)/i);
    // Diretrizes SIWC OSS: Manage usage como ação principal no banner de limite
    expect(alert.querySelector('a[href="https://chatgpt.com/#settings/Account"]')).not.toBeNull();
    // Preserva 100% da transcrição e das notas manuais
    expect(screen.getByText("Transcrição intacta mesmo com erro 429.")).toBeInTheDocument();
    expect(screen.getByLabelText(/Anotações manuais/i)).toHaveValue("Nota preservada");
  });

  it("trata erro 403 preservando transcrição/notas e impede geração atrasada de sobrescrever outra reunião", async () => {
    const user = userEvent.setup();
    const meetingA: MeetingDetailDto = {
      meeting: {
        id: "m-race-a",
        title: "Reunião A",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T15:00:00Z",
        endedAt: "2026-12-06T15:10:00Z",
        durationMs: 600_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
      },
      segments: [
        {
          id: "seg-a",
          source: "microphone",
          startMs: 1_000,
          endMs: 3_000,
          text: "Fala da reunião A.",
          final: true,
        },
      ],
      gaps: [],
      notes: "Nota A",
      latestSummary: null,
    };
    const meetingB: MeetingDetailDto = {
      meeting: {
        id: "m-race-b",
        title: "Reunião B",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T16:00:00Z",
        endedAt: "2026-12-06T16:10:00Z",
        durationMs: 600_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
      },
      segments: [
        {
          id: "seg-b",
          source: "system",
          startMs: 1_000,
          endMs: 3_000,
          text: "Fala da reunião B.",
          final: true,
        },
      ],
      gaps: [],
      notes: "Nota B preservada",
      latestSummary: null,
    };

    const { backend } = createMockBackend(
      { ...READY_STATUS, codexConnected: true, codexAccountLabel: "dev@example.com" },
      [meetingA, meetingB],
    );

    let resolveA: ((v: SummaryVersion) => void) | null = null;
    backend.generateMeetingSummary = vi.fn((meetingId: string) => {
      if (meetingId === "m-race-a") {
        return new Promise<SummaryVersion>((resolve) => {
          resolveA = resolve;
        });
      }
      return Promise.reject({
        code: "subscription_sharing_user_not_eligible",
        message: "conta não elegível (403)",
      });
    });

    render(<App backend={backend} />);
    await user.click(await screen.findByText("Reunião A"));
    await user.click(screen.getByRole("button", { name: /^Gerar resumo$/i }));

    // Usuário troca para Reunião B antes da geração de A concluir
    await user.click(screen.getByText("Reunião B"));
    expect(await screen.findByText("Fala da reunião B.")).toBeInTheDocument();

    // A termina atrasada e NÃO pode sobrescrever o detalhe de B
    await act(async () => {
      resolveA?.({
        id: "sum-a",
        meetingId: "m-race-a",
        templateId: "tpl-technical",
        summary: "Resumo atrasado de A.",
        decisions: [],
        actionItems: [],
        openQuestions: [],
        topics: [],
        createdAt: "2026-12-06T16:05:00Z",
      });
    });
    expect(screen.getByText("Fala da reunião B.")).toBeInTheDocument();
    expect(screen.queryByText("Resumo atrasado de A.")).not.toBeInTheDocument();

    // Na Reunião B, erro 403 preserva transcrição e notas
    await user.click(screen.getByRole("button", { name: /^Gerar resumo$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(
      /Conta ChatGPT não elegível \(403\)/i,
    );
    expect(screen.getByText("Fala da reunião B.")).toBeInTheDocument();
    expect(screen.getByLabelText(/Anotações manuais/i)).toHaveValue("Nota B preservada");
  });

  it("exibe erro ao falhar salvamento de notas durante a captura e permite nova tentativa com o mesmo texto", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(READY_STATUS);
    let failOnce = true;
    backend.saveMeetingNotes = vi.fn(async () => {
      if (failOnce) {
        failOnce = false;
        throw { code: "sqlite_error", message: "falha temporária ao salvar nota" };
      }
    });
    backend.pauseRecording = vi.fn(async () => {
      throw { code: "capture_pause_failed", message: "falha ao pausar gravação" };
    });

    render(<App backend={backend} />);
    await user.click(await screen.findByRole("button", { name: /Iniciar primeira reunião/i }));
    await user.click(await screen.findByRole("button", { name: /Iniciar gravação/i }));

    // Erro independente de captura (pausar gravação)
    await user.click(await screen.findByRole("button", { name: /^Pausar$/i }));
    expect(await screen.findByText(/falha ao pausar gravação/i)).toBeInTheDocument();

    const notesInput = await screen.findByLabelText(/Anotações manuais/i);
    await user.type(notesInput, "Nota importante ao vivo");
    await user.tab();

    expect(await screen.findByText(/falha temporária ao salvar nota/i)).toBeInTheDocument();
    expect(backend.saveMeetingNotes).toHaveBeenCalledTimes(1);

    // Novo foco e blur com o MESMO texto tenta salvar novamente, limpa o erro da nota e PRESERVA o erro independente de captura
    await user.click(notesInput);
    await user.tab();
    await waitFor(() => expect(backend.saveMeetingNotes).toHaveBeenCalledTimes(2));
    await waitFor(() =>
      expect(screen.queryByText(/falha temporária ao salvar nota/i)).not.toBeInTheDocument(),
    );
    expect(screen.getByText(/falha ao pausar gravação/i)).toBeInTheDocument();
  });

  it("não deixa reuniões presas no filtro da sidebar quando a quantidade cai para 3 ou menos", async () => {
    const user = userEvent.setup();
    const makeMeeting = (id: string, title: string): MeetingDetailDto => ({
      meeting: {
        id,
        title,
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T14:00:00Z",
        endedAt: "2026-12-06T14:10:00Z",
        durationMs: 600_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 0,
      },
      segments: [],
      gaps: [],
      notes: "",
      latestSummary: null,
    });

    const { backend } = createMockBackend(READY_STATUS, [
      makeMeeting("m-f1", "Alpha Sync"),
      makeMeeting("m-f2", "Beta Review"),
      makeMeeting("m-f3", "Gamma Demo"),
      makeMeeting("m-f4", "Delta Retro"),
    ]);

    render(<App backend={backend} />);
    const filterInput = await screen.findByLabelText(/Filtrar reuniões/i);
    await user.type(filterInput, "Alpha");
    expect(screen.getByText("Alpha Sync")).toBeInTheDocument();
    expect(screen.queryByText("Beta Review")).not.toBeInTheDocument();

    // Seleciona Alpha Sync e exclui -> restam 3 reuniões, campo de filtro some e todas voltam a aparecer
    await user.click(screen.getByText("Alpha Sync"));
    await user.click(await screen.findByRole("button", { name: /^Excluir$/i }));
    await user.click(await screen.findByRole("button", { name: /Confirmar exclusão/i }));

    await waitFor(() =>
      expect(screen.queryByLabelText(/Filtrar reuniões/i)).not.toBeInTheDocument(),
    );
    expect(await screen.findByText("Beta Review")).toBeInTheDocument();
    expect(screen.getByText("Gamma Demo")).toBeInTheDocument();
    expect(screen.getByText("Delta Retro")).toBeInTheDocument();
  });

  it("bloqueia fechamento dos Ajustes durante operação ativa e gerencia foco/trap modal", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(READY_STATUS);
    let resolveLogin:
      | ((value: {
          connected: boolean;
          accountLabel: string | null;
          codexAvailable: boolean;
        }) => void)
      | null = null;
    backend.startCodexLogin = vi.fn(
      () =>
        new Promise<{
          connected: boolean;
          accountLabel: string | null;
          codexAvailable: boolean;
        }>((resolve) => {
          resolveLogin = resolve;
        }),
    );

    render(<App backend={backend} />);
    const settingsTrigger = await screen.findByRole("button", { name: /Ajustes/i });
    await user.click(settingsTrigger);

    const dialog = await screen.findByRole("dialog");
    // Foco inicial deve ir para dentro do modal
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab e Shift+Tab mantêm o foco preso dentro do diálogo
    await user.keyboard("{Shift>}{Tab}{/Shift}");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Tab}");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Inicia login Codex (assíncrono) -> Escape e botões de fechar ficam bloqueados
    await user.click(screen.getByRole("button", { name: /Continue with ChatGPT/i }));
    expect(screen.getByRole("button", { name: /Fechar ajustes/i })).toBeDisabled();
    expect(screen.getByRole("button", { name: /^Fechar$/i })).toBeDisabled();
    await user.keyboard("{Escape}");
    expect(screen.getByRole("dialog")).toBeInTheDocument();

    // Após concluir operação, Escape fecha e restaura foco para o botão Ajustes
    await act(async () => {
      resolveLogin?.({
        connected: true,
        accountLabel: "dev@example.com",
        codexAvailable: true,
      });
    });
    await waitFor(() =>
      expect(screen.getByRole("button", { name: /Fechar ajustes/i })).not.toBeDisabled(),
    );
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(settingsTrigger);
  });

  it("ConfirmDialog expõe aria-describedby, contém foco e restaura foco ao cancelar", async () => {
    const user = userEvent.setup();
    const savedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-confirm-a11y",
        title: "Reunião A11y",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T14:00:00Z",
        endedAt: "2026-12-06T14:10:00Z",
        durationMs: 600_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 0,
      },
      segments: [],
      gaps: [],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend(READY_STATUS, [savedMeeting]);
    render(<App backend={backend} />);
    await user.click(await screen.findByText("Reunião A11y"));

    const deleteTrigger = await screen.findByRole("button", { name: /^Excluir$/i });
    await user.click(deleteTrigger);

    const dialog = await screen.findByRole("dialog");
    const describedById = dialog.getAttribute("aria-describedby");
    expect(describedById).toBeTruthy();
    expect(document.getElementById(describedById ?? "")).toHaveTextContent(
      /Esta ação não pode ser desfeita/i,
    );
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Tab e Shift+Tab ficam contidos nos botões do diálogo
    await user.keyboard("{Tab}");
    expect(dialog.contains(document.activeElement)).toBe(true);
    await user.keyboard("{Tab}");
    expect(dialog.contains(document.activeElement)).toBe(true);

    // Escape fecha e devolve foco ao botão Excluir
    await user.keyboard("{Escape}");
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());
    expect(document.activeElement).toBe(deleteTrigger);
  });
});

describe("Pauta Desktop UI (Spec 005 — Conta, Workspaces, Sync e Compartilhamento)", () => {
  it("fluxo completo: entrar na conta, criar workspace, sincronizar histórico, ler compartilhada em modo somente leitura e compartilhar própria reunião", async () => {
    const user = userEvent.setup();
    const ownMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-own-sync",
        title: "Alinhamento Produto",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T18:00:00Z",
        endedAt: "2026-12-06T18:20:00Z",
        durationMs: 1_200_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
        visibility: "private",
        syncRevision: 0,
        syncedAt: null,
        remoteReadonly: false,
      },
      segments: [
        {
          id: "seg-own-1",
          source: "microphone",
          startMs: 1_000,
          endMs: 3_000,
          text: "Vamos sincronizar com o workspace.",
          final: true,
        },
      ],
      gaps: [],
      notes: "Nota própria",
      latestSummary: null,
    };

    const peerSharedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-peer-ro",
        title: "Design Review do Colega",
        status: "ready",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T17:00:00Z",
        endedAt: "2026-12-06T17:30:00Z",
        durationMs: 1_800_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 1,
        workspaceId: "ws-1",
        visibility: "shared",
        ownerId: "user-bob",
        syncRevision: 2,
        syncedAt: "2026-12-06T17:31:00Z",
        remoteReadonly: true,
      },
      segments: [
        {
          id: "seg-peer-1",
          source: "system",
          startMs: 500,
          endMs: 2_000,
          text: "Proposta final aprovada pelo time.",
          final: true,
        },
      ],
      gaps: [],
      notes: "Notas do Bob",
      latestSummary: null,
    };

    let accountState = {
      connected: false,
      sessionExpired: false,
      apiBaseUrl: null as string | null,
      userId: null as string | null,
      userEmail: null as string | null,
      userName: null as string | null,
      activeWorkspaceId: null as string | null,
      activeWorkspaceName: null as string | null,
      activeWorkspaceRole: null as "owner" | "admin" | "member" | "viewer" | null,
      pendingSyncCount: 0,
      lastSyncedAt: null as string | null,
    };

    const store = new Map<string, MeetingDetailDto>([[ownMeeting.meeting.id, ownMeeting]]);

    const { backend } = createMockBackend(READY_STATUS, [ownMeeting]);
    backend.getAppStatus = vi.fn(async () => ({ ...READY_STATUS, account: { ...accountState } }));
    backend.listMeetings = vi.fn(async () => Array.from(store.values()).map((d) => d.meeting));
    backend.getMeeting = vi.fn(async (id: string) => {
      const found = store.get(id);
      if (!found) throw { code: "not_found", message: "Não encontrada" };
      return found;
    });
    backend.pautaLogin = vi.fn(async (apiBaseUrl, email) => {
      accountState = {
        ...accountState,
        connected: true,
        apiBaseUrl,
        userId: "user-alice",
        userEmail: email,
        userName: "Alice",
      };
      return {
        userId: "user-alice",
        userEmail: email,
        userName: "Alice",
        apiBaseUrl,
        workspaces: [],
      };
    });
    backend.pautaRegister = vi.fn();
    backend.pautaLogout = vi.fn(async () => {
      accountState = { ...accountState, connected: false, activeWorkspaceId: null };
    });
    backend.pautaListWorkspaces = vi.fn(async () => []);
    backend.pautaCreateWorkspace = vi.fn(async (name, slug) => {
      accountState = {
        ...accountState,
        activeWorkspaceId: "ws-1",
        activeWorkspaceName: name,
        activeWorkspaceRole: "owner",
      };
      return { id: "ws-1", name, slug, role: "owner" as const };
    });
    backend.pautaSelectWorkspace = vi.fn();
    backend.pautaListWorkspaceMembers = vi.fn(async () => [
      { userId: "user-alice", email: "alice@example.com", name: "Alice", role: "owner" as const },
      { userId: "user-bob", email: "bob@example.com", name: "Bob", role: "member" as const },
    ]);
    backend.pautaSyncNow = vi.fn(async () => {
      const syncedOwn: MeetingDetailDto = {
        ...ownMeeting,
        meeting: {
          ...ownMeeting.meeting,
          workspaceId: "ws-1",
          ownerId: "user-alice",
          syncRevision: 1,
          syncedAt: "2026-12-06T18:25:00Z",
        },
      };
      store.set(syncedOwn.meeting.id, syncedOwn);
      store.set(peerSharedMeeting.meeting.id, peerSharedMeeting);
      accountState = { ...accountState, lastSyncedAt: "2026-12-06T18:25:00Z" };
      return {
        connected: true,
        pushedMeetings: 1,
        deletedRemote: 0,
        pulledReadonly: 1,
        purgedRevoked: 0,
        purgedDeleted: 0,
        conflicts: 0,
        pendingRemaining: 0,
      };
    });
    backend.pautaUpdateMeetingSharing = vi.fn(async (meetingId, visibility, sharedWithUserIds) => {
      const existing = store.get(meetingId);
      if (existing) {
        store.set(meetingId, {
          ...existing,
          meeting: { ...existing.meeting, visibility, syncRevision: 2 },
        });
      }
      return { visibility, sharedWithUserIds, syncRevision: 2 };
    });

    render(<App backend={backend} />);
    await screen.findByText("Alinhamento Produto");
    // INV-04: nenhuma chamada de sync automática enquanto desconectado!
    expect(backend.pautaSyncNow).not.toHaveBeenCalled();

    // 1. Abre Ajustes -> entra na conta Pauta -> cria workspace -> sincroniza
    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    await user.type(screen.getByLabelText(/E-mail da conta Pauta/i), "alice@example.com");
    await user.type(screen.getByLabelText(/Senha da conta Pauta/i), "SenhaForte123!");
    await user.click(screen.getByRole("button", { name: /Entrar na conta Pauta/i }));
    expect(backend.pautaLogin).toHaveBeenCalledWith(
      "http://127.0.0.1:3001",
      "alice@example.com",
      "SenhaForte123!",
    );

    await user.type(await screen.findByLabelText(/Nome do novo workspace/i), "Time Produto");
    await user.type(screen.getByLabelText(/Slug do novo workspace/i), "time-produto");
    await user.click(screen.getByRole("button", { name: /^Criar$/i }));
    expect(backend.pautaCreateWorkspace).toHaveBeenCalledWith("Time Produto", "time-produto");

    await user.click(screen.getByRole("button", { name: /Sincronizar agora/i }));
    expect(await screen.findByText(/1 enviadas, 1 compartilhadas/i)).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /^Fechar$/i }));

    // 2. Sidebar agrupa "Compartilhadas comigo" com badge "Somente leitura"
    expect(await screen.findByText(/Compartilhadas comigo/i)).toBeInTheDocument();
    await user.click(screen.getByText("Design Review do Colega"));

    // Reunião compartilhada abre estritamente em modo somente leitura
    expect(await screen.findByText("Notas do Bob")).toBeInTheDocument();
    expect(screen.queryByLabelText(/Título da reunião/i)).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Excluir$/i })).not.toBeInTheDocument();
    expect(screen.queryByRole("button", { name: /^Compartilhar$/i })).not.toBeInTheDocument();

    // 3. Reunião própria sincronizada exibe botão "Compartilhar" e permite compartilhar com Bob
    await user.click(screen.getByText("Alinhamento Produto"));
    await user.click(await screen.findByRole("button", { name: /^Compartilhar$/i }));
    expect(await screen.findByRole("dialog")).toHaveTextContent(/Compartilhar reunião/i);

    await user.click(screen.getByRole("button", { name: /Compartilhada/i }));
    const bobCheckbox = await screen.findByRole("checkbox", { name: /Bob/i });
    await user.click(bobCheckbox);
    await user.click(screen.getByRole("button", { name: /Salvar compartilhamento/i }));

    expect(backend.pautaUpdateMeetingSharing).toHaveBeenCalledWith("m-own-sync", "shared", [
      "user-bob",
    ]);
    await waitFor(() => expect(screen.queryByRole("dialog")).not.toBeInTheDocument());

    // 4. Selecionar "Nenhum workspace selecionado (modo local)" desativa sync e limpa detalhe readonly em memória
    await user.click(screen.getByText("Design Review do Colega"));
    expect(await screen.findByText("Notas do Bob")).toBeInTheDocument();
    backend.pautaSelectWorkspace = vi.fn(async (wsId) => {
      if (wsId === null) {
        accountState = {
          ...accountState,
          activeWorkspaceId: null,
          activeWorkspaceName: null,
          activeWorkspaceRole: null,
        };
        store.delete(peerSharedMeeting.meeting.id);
        return null;
      }
      return { id: wsId, name: "Time Produto", slug: "time-produto", role: "owner" as const };
    });
    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    await user.selectOptions(screen.getByLabelText(/Workspace ativo/i), "");
    expect(backend.pautaSelectWorkspace).toHaveBeenCalledWith(null);
    await user.click(screen.getByRole("button", { name: /^Fechar$/i }));
    expect(screen.queryByText("Notas do Bob")).not.toBeInTheDocument();
    expect(screen.queryByText("Design Review do Colega")).not.toBeInTheDocument();
  });

  it("Spec 005 regressão: não chama API no startup sem workspace, limpa senha após erro e oculta Compartilhar se ownerId !== currentUserId", async () => {
    const user = userEvent.setup();
    const foreignSyncedMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-foreign-owner",
        title: "Outro Dono",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T18:00:00Z",
        endedAt: "2026-12-06T18:10:00Z",
        durationMs: 600_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 0,
        workspaceId: "ws-1",
        ownerId: "user-other",
        visibility: "workspace",
        syncRevision: 1,
        syncedAt: "2026-12-06T18:11:00Z",
        remoteReadonly: false,
      },
      segments: [],
      gaps: [],
      notes: "",
      latestSummary: null,
    };

    const { backend } = createMockBackend(
      {
        ...READY_STATUS,
        account: {
          connected: true,
          sessionExpired: false,
          apiBaseUrl: "http://127.0.0.1:3001",
          userId: "user-alice",
          userEmail: "alice@example.com",
          userName: "Alice",
          activeWorkspaceId: null,
          activeWorkspaceName: null,
          activeWorkspaceRole: null,
          pendingSyncCount: 0,
          lastSyncedAt: null,
        },
      },
      [foreignSyncedMeeting],
    );
    backend.pautaListWorkspaces = vi.fn(async () => []);
    backend.pautaUpdateMeetingSharing = vi.fn();

    render(<App backend={backend} />);
    await screen.findByText("Outro Dono");
    // Sem workspace ativo, nenhuma chamada HTTP no startup (INV-04)!
    expect(backend.pautaListWorkspaces).not.toHaveBeenCalled();

    // Mesmo com syncedAt e remoteReadonly=false, ownerId !== currentUserId não exibe Compartilhar (R4.3).
    await user.click(screen.getByText("Outro Dono"));
    expect(screen.queryByRole("button", { name: /^Compartilhar$/i })).not.toBeInTheDocument();

    // Em caso de erro no login, o campo de senha é limpo imediatamente.
    cleanup();
    const { backend: b2 } = createMockBackend({
      ...READY_STATUS,
      account: {
        connected: false,
        sessionExpired: false,
        apiBaseUrl: null,
        userId: null,
        userEmail: null,
        userName: null,
        activeWorkspaceId: null,
        activeWorkspaceName: null,
        activeWorkspaceRole: null,
        pendingSyncCount: 0,
        lastSyncedAt: null,
      },
    });
    b2.pautaLogin = vi.fn(async () => {
      throw { code: "invalid_credentials", message: "E-mail ou senha inválidos." };
    });
    b2.pautaRegister = vi.fn();
    render(<App backend={b2} />);
    await screen.findByText(/Nenhuma reunião gravada ainda/i);
    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    await user.type(screen.getByLabelText(/E-mail da conta Pauta/i), "alice@example.com");
    const pwdInput = screen.getByLabelText(/Senha da conta Pauta/i);
    await user.type(pwdInput, "SenhaErrada123");
    await user.click(screen.getByRole("button", { name: /Entrar na conta Pauta/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/inválidos/i);
    expect(pwdInput).toHaveValue("");
  });

  it("Spec 005 regressão: erro em troca de workspace ou logout ainda reidrata status e lista reais do backend", async () => {
    const user = userEvent.setup();
    const readonlyMeeting: MeetingDetailDto = {
      meeting: {
        id: "m-ro-err",
        title: "Reunião Remota",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-06T18:00:00Z",
        endedAt: "2026-12-06T18:10:00Z",
        durationMs: 600_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 0,
        workspaceId: "ws-a",
        ownerId: "user-bob",
        visibility: "workspace",
        syncRevision: 1,
        syncedAt: "2026-12-06T18:11:00Z",
        remoteReadonly: true,
      },
      segments: [],
      gaps: [],
      notes: "Notas remotas",
      latestSummary: null,
    };

    let account = {
      connected: true,
      sessionExpired: false,
      apiBaseUrl: "http://127.0.0.1:3001",
      userId: "user-alice" as string | null,
      userEmail: "alice@example.com" as string | null,
      userName: "Alice" as string | null,
      activeWorkspaceId: "ws-a" as string | null,
      activeWorkspaceName: "WS A" as string | null,
      activeWorkspaceRole: "owner" as "owner" | "admin" | "member" | "viewer" | null,
      pendingSyncCount: 0,
      lastSyncedAt: null as string | null,
    };
    const store = new Map<string, MeetingDetailDto>([
      [readonlyMeeting.meeting.id, readonlyMeeting],
    ]);
    const { backend } = createMockBackend({ ...READY_STATUS, account }, [readonlyMeeting]);
    backend.getAppStatus = vi.fn(async () => ({ ...READY_STATUS, account: { ...account } }));
    backend.listMeetings = vi.fn(async () => Array.from(store.values()).map((d) => d.meeting));
    backend.getMeeting = vi.fn(async (id: string) => {
      const found = store.get(id);
      if (!found) throw { code: "not_found", message: "Não encontrada" };
      return found;
    });
    backend.pautaListWorkspaces = vi.fn(async () => [
      { id: "ws-a", name: "WS A", slug: "ws-a", role: "owner" as const },
      { id: "ws-b", name: "WS B", slug: "ws-b", role: "owner" as const },
    ]);
    // Simula falha após commit parcial no backend (ex.: checkpoint WAL): workspace mudou e readonly foi purgada.
    backend.pautaSelectWorkspace = vi.fn(async () => {
      account = { ...account, activeWorkspaceId: "ws-b", activeWorkspaceName: "WS B" };
      store.delete(readonlyMeeting.meeting.id);
      throw { code: "sqlite_error", message: "falha no checkpoint" };
    });
    backend.pautaLogout = vi.fn(async () => {
      account = {
        ...account,
        connected: false,
        userId: null,
        userEmail: null,
        userName: null,
        activeWorkspaceId: null,
        activeWorkspaceName: null,
        activeWorkspaceRole: null,
      };
      throw { code: "secret_error", message: "falha ao remover credencial" };
    });

    render(<App backend={backend} />);
    await screen.findByText("Reunião Remota");
    await user.click(screen.getByText("Reunião Remota"));
    expect(await screen.findByText("Notas remotas")).toBeInTheDocument();

    await user.click(screen.getByRole("button", { name: /Ajustes/i }));
    const wsSelect = (await screen.findByLabelText(/Workspace ativo/i)) as HTMLSelectElement;
    expect(wsSelect.value).toBe("ws-a");

    await user.selectOptions(wsSelect, "ws-b");
    expect(await screen.findByRole("alert")).toHaveTextContent(/checkpoint/i);
    // Mesmo com erro, a UI reidratou o workspace real do backend ("ws-b") e limpou o detalhe purgado.
    await waitFor(() => expect(wsSelect.value).toBe("ws-b"));

    // Agora testa erro em logout após mudança no backend: UI deve refletir desconexão e limpar workspaces.
    await user.click(screen.getByRole("button", { name: /^Sair$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/credencial/i);
    expect(
      await screen.findByRole("button", { name: /Entrar na conta Pauta/i }),
    ).toBeInTheDocument();
  });
});

describe("Pauta Desktop UI (Spec 006 — pergunta com citação)", () => {
  const WORKSPACE_ID = "00000000-0000-7000-8000-0000000000aa";
  const USER_ID = "00000000-0000-7000-8000-00000000000a";

  const CONNECTED_STATUS: AppStatus = {
    ...READY_STATUS,
    codexConnected: true,
    codexAccountLabel: "dev@example.com",
    account: {
      connected: true,
      sessionExpired: false,
      apiBaseUrl: "http://127.0.0.1:3000",
      userId: USER_ID,
      userEmail: "dev@example.com",
      userName: "Dev",
      activeWorkspaceId: WORKSPACE_ID,
      activeWorkspaceName: "Time",
      activeWorkspaceRole: "member",
      pendingSyncCount: 0,
      lastSyncedAt: null,
    },
  };

  function syncedMeeting(overrides: Partial<MeetingDetailDto["meeting"]> = {}): MeetingDetailDto {
    return {
      meeting: {
        id: "m-sync-1",
        title: "Renovação do contrato",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-07T10:00:00Z",
        endedAt: "2026-12-07T10:30:00Z",
        durationMs: 1_800_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 2,
        workspaceId: WORKSPACE_ID,
        visibility: "workspace",
        ownerId: USER_ID,
        syncRevision: 1,
        syncedAt: "2026-12-07T10:31:00Z",
        remoteReadonly: false,
        ...overrides,
      },
      segments: [
        {
          id: "seg-abertura",
          source: "microphone",
          startMs: 0,
          endMs: 4_000,
          text: "Bom dia a todos.",
          final: true,
        },
        {
          id: "seg-prazo",
          source: "system",
          startMs: 65_000,
          endMs: 69_000,
          text: "O prazo do contrato ficou para quinze de março.",
          final: true,
        },
      ],
      gaps: [],
      notes: "",
      latestSummary: null,
    };
  }

  const ANSWERED: MeetingAnswer = {
    status: "answered",
    answer: "O prazo ficou para quinze de março.",
    citations: [
      {
        label: "S1",
        meetingId: "m-sync-1",
        meetingTitle: "Renovação do contrato",
        segmentId: "seg-prazo",
        startMs: 65_000,
        endMs: 69_000,
      },
    ],
  };

  it("só envia ao selecionar Perguntar, mostra a resposta e o clique na fonte destaca o trecho no timestamp", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(CONNECTED_STATUS, [syncedMeeting()]);
    const ask = vi.fn(async () => structuredClone(ANSWERED));
    backend.askMeetingQuestion = ask;
    const revalidate = vi.fn(async () => undefined);
    Object.assign(backend, { revalidateMeetingCitation: revalidate });
    render(<App backend={backend} />);

    await user.click(await screen.findByText("Renovação do contrato"));
    expect(
      await screen.findByText(/pergunta e os trechos autorizados recuperados desta reunião/i),
    ).toBeInTheDocument();
    const field = screen.getByLabelText(/Pergunta sobre a reunião/i);
    await user.type(field, "Qual é o prazo do contrato?");
    expect(ask).not.toHaveBeenCalled();

    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    expect(ask).toHaveBeenCalledTimes(1);
    expect(ask).toHaveBeenCalledWith("m-sync-1", "Qual é o prazo do contrato?");
    expect(await screen.findByText("O prazo ficou para quinze de março.")).toBeInTheDocument();

    const source = screen.getByRole("button", { name: /Fonte S1 01:05 — Renovação do contrato/i });
    expect(source).toHaveTextContent("01:05");

    const scrollIntoViewMock = vi.fn();
    const original = HTMLElement.prototype.scrollIntoView;
    HTMLElement.prototype.scrollIntoView = scrollIntoViewMock;
    try {
      await user.click(screen.getByRole("button", { name: /^Transcrição/i }));
      await user.click(source);
      expect(revalidate).toHaveBeenCalledWith("m-sync-1", "seg-prazo");
      const node = document.querySelector('[data-segment-id="seg-prazo"]');
      expect(node).toHaveAttribute("data-highlighted", "true");
      expect(scrollIntoViewMock).toHaveBeenCalledTimes(1);
    } finally {
      HTMLElement.prototype.scrollIntoView = original;
    }
  });

  it("ao perder acesso à citação, descarta a resposta mesmo com o trecho em cache", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(CONNECTED_STATUS, [syncedMeeting()]);
    backend.askMeetingQuestion = vi.fn(async () => structuredClone(ANSWERED));
    const revalidate = vi.fn(async () => {
      throw { code: "not_found", message: "Reunião não encontrada." };
    });
    Object.assign(backend, { revalidateMeetingCitation: revalidate });

    render(<App backend={backend} />);
    await user.click(await screen.findByText("Renovação do contrato"));
    await user.type(await screen.findByLabelText(/Pergunta sobre a reunião/i), "Qual é o prazo?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    await user.click(await screen.findByRole("button", { name: /Fonte S1 01:05/i }));

    expect(revalidate).toHaveBeenCalledWith("m-sync-1", "seg-prazo");
    expect(screen.queryByText("O prazo ficou para quinze de março.")).toBeNull();
    expect(
      document.querySelector('[data-segment-id="seg-prazo"][data-highlighted="true"]'),
    ).toBeNull();
  });

  it("mostra insuficiência de evidência e erros 429/403 sem alterar a transcrição", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(CONNECTED_STATUS, [syncedMeeting()]);
    const ask = vi
      .fn<NonNullable<typeof backend.askMeetingQuestion>>()
      .mockResolvedValueOnce({ status: "insufficient_evidence", answer: null, citations: [] })
      .mockRejectedValueOnce({
        code: "subscription_sharing_usage_limit_exceeded",
        message: "limite de uso do plano ChatGPT atingido (429); tente novamente mais tarde",
      })
      .mockRejectedValueOnce({
        code: "subscription_sharing_user_not_eligible",
        message: "sua conta ChatGPT não está elegível para o uso via Codex App Server (403)",
      });
    backend.askMeetingQuestion = ask;
    render(<App backend={backend} />);

    await user.click(await screen.findByText("Renovação do contrato"));
    await user.type(screen.getByLabelText(/Pergunta sobre a reunião/i), "Quem assinou?");
    const button = screen.getByRole("button", { name: /^Perguntar$/i });

    await user.click(button);
    expect(await screen.findByText(/Não há evidência suficiente/i)).toBeInTheDocument();

    await user.click(button);
    expect(await screen.findByRole("alert")).toHaveTextContent(/429/);
    await user.click(button);
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/403/));

    // A transcrição continua íntegra e a reunião não muda de status.
    expect(screen.getByText("O prazo do contrato ficou para quinze de março.")).toBeInTheDocument();
    expect(backend.generateMeetingSummary).not.toHaveBeenCalled();
  });

  it("não oferece pergunta sem conta/workspace, em reunião local não sincronizada ou de outro workspace; sem Codex pede conexão", async () => {
    const user = userEvent.setup();
    const cases: Array<[AppStatus, MeetingDetailDto]> = [
      [READY_STATUS, syncedMeeting()],
      [CONNECTED_STATUS, syncedMeeting({ syncedAt: null, workspaceId: null })],
      [CONNECTED_STATUS, syncedMeeting({ workspaceId: "00000000-0000-7000-8000-0000000000bb" })],
    ];
    for (const [status, meeting] of cases) {
      const { backend } = createMockBackend(status, [meeting]);
      backend.askMeetingQuestion = vi.fn(async () => structuredClone(ANSWERED));
      render(<App backend={backend} />);
      await user.click(await screen.findByText("Renovação do contrato"));
      expect(await screen.findByLabelText(/Anotações manuais/i)).toBeInTheDocument();
      expect(screen.queryByLabelText(/Pergunta sobre a reunião/i)).not.toBeInTheDocument();
      cleanup();
    }

    const { backend } = createMockBackend(
      { ...CONNECTED_STATUS, codexConnected: false, codexAccountLabel: null },
      [syncedMeeting()],
    );
    const ask = vi.fn(async () => structuredClone(ANSWERED));
    backend.askMeetingQuestion = ask;
    render(<App backend={backend} />);
    await user.click(await screen.findByText("Renovação do contrato"));
    await user.type(await screen.findByLabelText(/Pergunta sobre a reunião/i), "Qual o prazo?");
    expect(screen.getByRole("button", { name: /^Perguntar$/i })).toBeDisabled();
    expect(screen.getByText(/Conecte sua conta ChatGPT/i)).toBeInTheDocument();
    expect(ask).not.toHaveBeenCalled();
  });

  it("descarta resposta em voo quando o escopo muda (inclusive A → B → A) e limpa a resposta exibida", async () => {
    const user = userEvent.setup();
    let resolveAsk: (a: MeetingAnswer) => void = () => {};
    const onAsk = vi.fn(
      () =>
        new Promise<MeetingAnswer>((resolve) => {
          resolveAsk = resolve;
        }),
    );
    const props = {
      meetingId: "m-sync-1",
      codexConnected: true,
      segmentIds: ["seg-prazo"],
      onAsk,
      onSelectCitation: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const { rerender } = render(<MeetingQuestionPanel {...props} scopeKey="A|ws#1" />);
    await user.type(screen.getByLabelText(/Pergunta sobre a reunião/i), "Qual o prazo?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));

    // A → B → A durante o turno: a chave volta igual, mas a geração mudou.
    rerender(<MeetingQuestionPanel {...props} scopeKey="B|ws#2" />);
    rerender(<MeetingQuestionPanel {...props} scopeKey="A|ws#3" />);
    await act(async () => resolveAsk(structuredClone(ANSWERED)));
    expect(screen.queryByText("O prazo ficou para quinze de março.")).not.toBeInTheDocument();

    // Resposta exibida é limpa ao trocar de escopo.
    await user.type(screen.getByLabelText(/Pergunta sobre a reunião/i), "Qual o prazo?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    await act(async () => resolveAsk(structuredClone(ANSWERED)));
    expect(screen.getByText("O prazo ficou para quinze de março.")).toBeInTheDocument();
    rerender(<MeetingQuestionPanel {...props} scopeKey="B|ws#4" />);
    expect(screen.queryByText("O prazo ficou para quinze de março.")).not.toBeInTheDocument();

    // Citação de trecho ausente do detalhe autorizado não navega.
    rerender(<MeetingQuestionPanel {...props} scopeKey="B|ws#4" segmentIds={[]} />);
    await user.type(screen.getByLabelText(/Pergunta sobre a reunião/i), "x");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    await act(async () => resolveAsk(structuredClone(ANSWERED)));
    await user.click(screen.getByRole("button", { name: /Fonte S1 01:05/i }));
    expect(props.onSelectCitation).not.toHaveBeenCalled();
    expect(screen.getByText(/Trecho indisponível/i)).toBeInTheDocument();
  });

  it.each(["exibida", "em voo"])("limpa uma resposta %s ao desconectar o Codex", async (state) => {
    const user = userEvent.setup();
    let resolveAsk: (answer: MeetingAnswer) => void = () => {};
    const props = {
      meetingId: "m-sync-1",
      scopeKey: "same-workspace",
      segmentIds: ["seg-prazo"],
      onAsk: () =>
        new Promise<MeetingAnswer>((resolve) => {
          resolveAsk = resolve;
        }),
      onSelectCitation: vi.fn(),
      onOpenSettings: vi.fn(),
    };
    const { rerender } = render(<MeetingQuestionPanel {...props} codexConnected />);
    await user.type(screen.getByLabelText(/Pergunta sobre a reunião/i), "Qual o prazo?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    if (state === "exibida") {
      await act(async () => resolveAsk(ANSWERED));
      expect(screen.getByText("O prazo ficou para quinze de março.")).toBeInTheDocument();
    }

    rerender(<MeetingQuestionPanel {...props} codexConnected={false} />);
    if (state === "em voo") await act(async () => resolveAsk(ANSWERED));
    expect(screen.queryByText("O prazo ficou para quinze de março.")).not.toBeInTheDocument();
    expect(screen.getByLabelText(/Pergunta sobre a reunião/i)).toHaveValue("");
  });
});

describe("Pauta Desktop UI (Spec 006 — Fatia 2: busca global e várias reuniões)", () => {
  const WORKSPACE_ID = "00000000-0000-7000-8000-0000000000aa";
  const OTHER_WORKSPACE_ID = "00000000-0000-7000-8000-0000000000bb";
  const USER_ID = "00000000-0000-7000-8000-00000000000a";

  function accountFor(workspaceId: string | null) {
    return {
      connected: true,
      sessionExpired: false,
      apiBaseUrl: "http://127.0.0.1:3000",
      userId: USER_ID,
      userEmail: "dev@example.com",
      userName: "Dev",
      activeWorkspaceId: workspaceId,
      activeWorkspaceName: workspaceId === OTHER_WORKSPACE_ID ? "Outro time" : "Time",
      activeWorkspaceRole: "member" as const,
      pendingSyncCount: 0,
      lastSyncedAt: null,
    };
  }

  const PAUTA_ONLY: AppStatus = { ...READY_STATUS, account: accountFor(WORKSPACE_ID) };
  const WITH_CODEX: AppStatus = {
    ...PAUTA_ONLY,
    codexConnected: true,
    codexAccountLabel: "dev@example.com",
  };

  function meeting(
    id: string,
    title: string,
    segments: MeetingDetailDto["segments"],
    overrides: Partial<MeetingDetailDto["meeting"]> = {},
  ): MeetingDetailDto {
    return {
      meeting: {
        id,
        title,
        status: "transcribed",
        failedStage: null,
        mode: "live",
        sttProvider: "local_whisper",
        billableDurationMs: 0,
        startedAt: "2026-12-07T10:00:00Z",
        endedAt: "2026-12-07T10:30:00Z",
        durationMs: 1_800_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: segments.length,
        workspaceId: WORKSPACE_ID,
        visibility: "workspace",
        ownerId: USER_ID,
        syncRevision: 1,
        syncedAt: "2026-12-07T10:31:00Z",
        remoteReadonly: false,
        ...overrides,
      },
      segments,
      gaps: [],
      notes: "",
      latestSummary: null,
    };
  }

  const MEETING_A = meeting("m-sync-a", "Reajuste anual", [
    {
      id: "seg-a-abertura",
      source: "microphone",
      startMs: 0,
      endMs: 4_000,
      text: "Bom dia.",
      final: true,
    },
    {
      id: "seg-a-reajuste",
      source: "microphone",
      startMs: 12_000,
      endMs: 16_000,
      text: "A cláusula de reajuste será revista em março.",
      final: true,
    },
  ]);
  const MEETING_B = meeting(
    "m-sync-b",
    "Kickoff do fornecedor",
    [
      {
        id: "seg-b-reajuste",
        source: "system",
        startMs: 30_000,
        endMs: 34_000,
        text: "A cláusula de reajuste fica atrelada ao IPCA.",
        final: true,
      },
    ],
    { ownerId: "00000000-0000-7000-8000-00000000000b", remoteReadonly: true },
  );

  const HITS: SearchHit[] = [
    {
      meetingId: "m-sync-a",
      meetingTitle: "Reajuste anual",
      meetingStartedAt: "2026-12-07T10:00:00.000Z",
      segmentId: "seg-a-reajuste",
      startMs: 12_000,
      endMs: 16_000,
      text: "A cláusula de reajuste será revista em março.",
      truncated: false,
    },
    {
      meetingId: "m-sync-b",
      meetingTitle: "Kickoff do fornecedor",
      meetingStartedAt: "2026-12-07T10:00:00.000Z",
      segmentId: "seg-b-reajuste",
      startMs: 30_000,
      endMs: 34_000,
      text: "A cláusula de reajuste fica atrelada ao IPCA.",
      truncated: false,
    },
  ];

  const TWO_SOURCES: MeetingAnswer = {
    status: "answered",
    answer: "O reajuste será revisto em março e fica atrelado ao IPCA.",
    citations: [
      {
        label: "S1",
        meetingId: "m-sync-a",
        meetingTitle: "Reajuste anual",
        segmentId: "seg-a-reajuste",
        startMs: 12_000,
        endMs: 16_000,
      },
      {
        label: "S2",
        meetingId: "m-sync-b",
        meetingTitle: "Kickoff do fornecedor",
        segmentId: "seg-b-reajuste",
        startMs: 30_000,
        endMs: 34_000,
      },
    ],
  };

  function deferred<T>() {
    let resolve: (value: T) => void = () => {};
    let reject: (err: unknown) => void = () => {};
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  }

  async function runSearch(user: ReturnType<typeof userEvent.setup>, query: string) {
    await user.click(await screen.findByRole("button", { name: /Buscar nas reuniões/i }));
    await user.type(await screen.findByLabelText(/^Buscar trechos/i), query);
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
  }

  function mockSearchAuthorization(
    backend: DesktopBackend,
    revalidate: (meetingId: string, segmentId: string) => Promise<void>,
  ) {
    backend.getSearchSource = async (meetingId, segmentId) => {
      await revalidate(meetingId, segmentId);
      return backend.getMeeting(meetingId);
    };
  }

  it("sem sessão Codex, busca só ao clicar, lista trechos das duas reuniões e o resultado abre o detalhe autorizado no timestamp", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(PAUTA_ONLY, [MEETING_A, MEETING_B]);
    const searchWorkspace = vi.fn(async () => structuredClone(HITS));
    const askMany = vi.fn(async () => structuredClone(TWO_SOURCES));
    const revalidate = vi.fn(async () => undefined);
    Object.assign(backend, {
      searchWorkspace,
      askMeetingsQuestion: askMany,
      revalidateMeetingCitation: revalidate,
    });
    mockSearchAuthorization(backend, revalidate);
    render(<App backend={backend} />);

    await user.click(await screen.findByRole("button", { name: /Buscar nas reuniões/i }));
    await user.type(await screen.findByLabelText(/^Buscar trechos/i), "cláusula de reajuste");
    expect(searchWorkspace).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
    expect(searchWorkspace).toHaveBeenCalledWith("cláusula de reajuste");

    expect(
      await screen.findByText("A cláusula de reajuste fica atrelada ao IPCA."),
    ).toBeInTheDocument();
    expect(screen.getByText("A cláusula de reajuste será revista em março.")).toBeInTheDocument();
    // Pergunta exige ChatGPT; a busca não.
    expect(screen.getByRole("button", { name: /^Perguntar$/i })).toBeDisabled();
    expect(screen.getByText(/Conecte sua conta ChatGPT/i)).toBeInTheDocument();
    expect(askMany).not.toHaveBeenCalled();

    await user.click(
      screen.getByRole("button", { name: /Abrir trecho 00:30 — Kickoff do fornecedor/i }),
    );
    expect(revalidate).toHaveBeenCalledWith("m-sync-b", "seg-b-reajuste");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Kickoff do fornecedor" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(document.querySelector('[data-segment-id="seg-b-reajuste"]')).toHaveAttribute(
        "data-highlighted",
        "true",
      ),
    );
  });

  it("abre a fonte autorizada mesmo se a reunião ainda não tem uma cópia local", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(PAUTA_ONLY, [MEETING_A]);
    const getSearchSource = vi.fn(async () => structuredClone(MEETING_B));
    Object.assign(backend, {
      searchWorkspace: vi.fn(async () => structuredClone(HITS)),
      getSearchSource,
    });
    render(<App backend={backend} />);
    await runSearch(user, "reajuste");
    await user.click(
      await screen.findByRole("button", { name: /Abrir trecho 00:30 — Kickoff do fornecedor/i }),
    );
    expect(getSearchSource).toHaveBeenCalledWith("m-sync-b", "seg-b-reajuste");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Kickoff do fornecedor" }),
    ).toBeInTheDocument();
    expect(document.querySelector('[data-segment-id="seg-b-reajuste"]')).toHaveAttribute(
      "data-highlighted",
      "true",
    );
  });

  it("seleciona duas reuniões, pergunta só por clique com aviso do ChatGPT e cada citação abre a reunião e o timestamp corretos", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(WITH_CODEX, [MEETING_A, MEETING_B]);
    const askMany = vi.fn(async () => structuredClone(TWO_SOURCES));
    const revalidate = vi.fn(async () => undefined);
    Object.assign(backend, {
      searchWorkspace: vi.fn(async () => structuredClone(HITS)),
      askMeetingsQuestion: askMany,
      revalidateMeetingCitation: revalidate,
    });
    mockSearchAuthorization(backend, revalidate);
    render(<App backend={backend} />);
    await runSearch(user, "reajuste");

    await user.click(await screen.findByRole("checkbox", { name: /Selecionar Reajuste anual/i }));
    await user.click(screen.getByRole("checkbox", { name: /Selecionar Kickoff do fornecedor/i }));
    expect(screen.getByText(/2 de 5 reuniões selecionadas/i)).toBeInTheDocument();
    expect(
      screen.getByText(
        /trechos autorizados recuperados das reuniões selecionadas são enviados ao ChatGPT/i,
      ),
    ).toBeInTheDocument();
    await user.type(
      screen.getByLabelText(/Pergunta sobre as reuniões selecionadas/i),
      "Como fica o reajuste?",
    );
    expect(askMany).not.toHaveBeenCalled();
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    expect(askMany).toHaveBeenCalledTimes(1);
    expect(askMany).toHaveBeenCalledWith(["m-sync-a", "m-sync-b"], "Como fica o reajuste?");

    expect(
      await screen.findByText("O reajuste será revisto em março e fica atrelado ao IPCA."),
    ).toBeInTheDocument();
    expect(
      screen.getByRole("button", { name: /Fonte S1 00:12 — Reajuste anual/i }),
    ).toBeInTheDocument();
    await user.click(
      screen.getByRole("button", { name: /Fonte S2 00:30 — Kickoff do fornecedor/i }),
    );
    expect(revalidate).toHaveBeenCalledWith("m-sync-b", "seg-b-reajuste");
    expect(
      await screen.findByRole("heading", { level: 1, name: "Kickoff do fornecedor" }),
    ).toBeInTheDocument();
    await waitFor(() =>
      expect(document.querySelector('[data-segment-id="seg-b-reajuste"]')).toHaveAttribute(
        "data-highlighted",
        "true",
      ),
    );
    expect(document.querySelector('[data-segment-id="seg-a-reajuste"]')).toBeNull();
  });

  it("revogação antes do clique: não abre detalhe, não destaca trecho em cache e descarta a resposta", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(WITH_CODEX, [MEETING_A, MEETING_B]);
    const revalidate = vi.fn(async () => {
      throw { code: "not_found", message: "Reunião não encontrada." };
    });
    Object.assign(backend, {
      searchWorkspace: vi.fn(async () => structuredClone(HITS)),
      askMeetingsQuestion: vi.fn(async () => structuredClone(TWO_SOURCES)),
      revalidateMeetingCitation: revalidate,
    });
    mockSearchAuthorization(backend, revalidate);
    render(<App backend={backend} />);
    await runSearch(user, "reajuste");
    await user.click(await screen.findByRole("checkbox", { name: /Selecionar Reajuste anual/i }));
    await user.click(screen.getByRole("checkbox", { name: /Selecionar Kickoff do fornecedor/i }));
    await user.type(screen.getByLabelText(/Pergunta sobre as reuniões selecionadas/i), "Reajuste?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    await user.click(await screen.findByRole("button", { name: /Fonte S2 00:30/i }));

    expect(revalidate).toHaveBeenCalledWith("m-sync-b", "seg-b-reajuste");
    expect(
      await screen.findByText(/Não foi possível confirmar o acesso ao trecho/i),
    ).toBeInTheDocument();
    expect(
      screen.queryByText("O reajuste será revisto em março e fica atrelado ao IPCA."),
    ).toBeNull();
    // O resultado da reunião revogada sai da lista; o outro permanece.
    expect(screen.queryByText("A cláusula de reajuste fica atrelada ao IPCA.")).toBeNull();
    expect(screen.getByText("A cláusula de reajuste será revista em março.")).toBeInTheDocument();
    expect(backend.getMeeting).not.toHaveBeenCalledWith("m-sync-b");
    expect(screen.queryByRole("heading", { name: "Kickoff do fornecedor" })).toBeNull();
    expect(document.querySelector('[data-highlighted="true"]')).toBeNull();
  });

  it("trata offline e 403/429 com estados estáveis, sem perder resultados nem seleção", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(WITH_CODEX, [MEETING_A, MEETING_B]);
    const searchWorkspace = vi
      .fn<NonNullable<typeof backend.searchWorkspace>>()
      .mockRejectedValueOnce({ code: "network", message: "sem conexão com a API do Pauta" })
      .mockResolvedValueOnce(structuredClone(HITS));
    const askMany = vi
      .fn<NonNullable<typeof backend.askMeetingsQuestion>>()
      .mockRejectedValueOnce({
        code: "subscription_sharing_usage_limit_exceeded",
        message: "limite de uso do plano ChatGPT atingido (429); tente novamente mais tarde",
      })
      .mockRejectedValueOnce({
        code: "subscription_sharing_user_not_eligible",
        message: "sua conta ChatGPT não está elegível para o uso via Codex App Server (403)",
      });
    Object.assign(backend, { searchWorkspace, askMeetingsQuestion: askMany });
    render(<App backend={backend} />);

    await runSearch(user, "reajuste");
    expect(await screen.findByRole("alert")).toHaveTextContent(/sem conexão/i);
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
    expect(
      await screen.findByText("A cláusula de reajuste será revista em março."),
    ).toBeInTheDocument();
    expect(screen.queryByRole("alert")).toBeNull();

    await user.click(screen.getByRole("checkbox", { name: /Selecionar Reajuste anual/i }));
    await user.type(screen.getByLabelText(/Pergunta sobre as reuniões selecionadas/i), "Reajuste?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    expect(await screen.findByRole("alert")).toHaveTextContent(/429/);
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    await waitFor(() => expect(screen.getByRole("alert")).toHaveTextContent(/403/));
    expect(screen.getByText("A cláusula de reajuste será revista em março.")).toBeInTheDocument();
    expect(screen.getByRole("checkbox", { name: /Selecionar Reajuste anual/i })).toBeChecked();
  });

  it.each(["network_error", "api_error"])(
    "preserva a seleção e permite tentar a fonte novamente após falha temporária %s",
    async (code) => {
      const user = userEvent.setup();
      const { backend } = createMockBackend(PAUTA_ONLY, [MEETING_A]);
      backend.searchWorkspace = vi.fn(async () => structuredClone(HITS));
      backend.getSearchSource = vi
        .fn<NonNullable<DesktopBackend["getSearchSource"]>>()
        .mockRejectedValueOnce({ code, message: "Falha temporária." })
        .mockResolvedValueOnce(structuredClone(MEETING_B));

      render(<App backend={backend} />);
      await runSearch(user, "reajuste");
      const selection = await screen.findByRole("checkbox", {
        name: /Selecionar Kickoff do fornecedor/i,
      });
      await user.click(selection);
      const source = screen.getByRole("button", { name: /Abrir trecho 00:30 — Kickoff/i });
      await user.click(source);
      expect(await screen.findByText(/Tente abrir o trecho novamente/i)).toBeInTheDocument();
      expect(selection).toBeChecked();
      expect(source).toBeInTheDocument();
      await user.click(source);
      expect(await screen.findByRole("heading", { name: "Kickoff do fornecedor" })).toBeVisible();
    },
  );

  it("anuncia a busca em andamento e a quantidade de trechos encontrados", async () => {
    const user = userEvent.setup();
    const { backend } = createMockBackend(PAUTA_ONLY, [MEETING_A]);
    const pending = deferred<SearchHit[]>();
    backend.searchWorkspace = vi.fn(() => pending.promise);

    render(<App backend={backend} />);
    await runSearch(user, "reajuste");
    expect(screen.getByRole("status", { name: "Resultados da busca" })).toHaveTextContent(
      "Buscando trechos.",
    );
    await act(async () => pending.resolve(structuredClone(HITS)));
    expect(screen.getByRole("status", { name: "Resultados da busca" })).toHaveTextContent(
      "2 trechos encontrados.",
    );
  });

  it("descarta busca e navegação tardias ao trocar de workspace (A → B → A)", async () => {
    const user = userEvent.setup();
    let account = accountFor(WORKSPACE_ID);
    const { backend } = createMockBackend(WITH_CODEX, [MEETING_A, MEETING_B]);
    backend.getAppStatus = vi.fn(async () => ({ ...WITH_CODEX, account: { ...account } }));
    backend.pautaListWorkspaces = vi.fn(async () => [
      { id: WORKSPACE_ID, name: "Time", slug: "time", role: "member" as const },
      { id: OTHER_WORKSPACE_ID, name: "Outro time", slug: "outro", role: "member" as const },
    ]);
    backend.pautaSelectWorkspace = vi.fn(async (id: string | null) => {
      account = accountFor(id);
      return null;
    });
    const pendingSearch = deferred<SearchHit[]>();
    const searchWorkspace = vi
      .fn<NonNullable<typeof backend.searchWorkspace>>()
      .mockImplementationOnce(() => pendingSearch.promise)
      .mockImplementation(async () => structuredClone(HITS));
    const pendingRevalidate = deferred<void>();
    Object.assign(backend, {
      searchWorkspace,
      askMeetingsQuestion: vi.fn(async () => structuredClone(TWO_SOURCES)),
      revalidateMeetingCitation: vi.fn(() => pendingRevalidate.promise),
    });
    backend.getSearchSource = async () => {
      await pendingRevalidate.promise;
      return structuredClone(MEETING_A);
    };
    render(<App backend={backend} />);

    const switchWorkspace = async (id: string) => {
      await user.click(screen.getByRole("button", { name: /Ajustes/i }));
      const select = (await screen.findByLabelText(/Workspace ativo/i)) as HTMLSelectElement;
      await user.selectOptions(select, id);
      await waitFor(() => expect(select.value).toBe(id));
      await user.keyboard("{Escape}");
    };

    // Busca em voo atravessa A → B → A: o resultado tardio nunca aparece.
    await runSearch(user, "reajuste");
    await switchWorkspace(OTHER_WORKSPACE_ID);
    await switchWorkspace(WORKSPACE_ID);
    await act(async () => pendingSearch.resolve(structuredClone(HITS)));
    expect(screen.queryByText("A cláusula de reajuste será revista em março.")).toBeNull();

    // Navegação em voo: a revalidação termina depois da troca de escopo e não abre o detalhe.
    await user.type(screen.getByLabelText(/^Buscar trechos/i), "reajuste");
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
    await user.click(
      await screen.findByRole("button", { name: /Abrir trecho 00:12 — Reajuste anual/i }),
    );
    await switchWorkspace(OTHER_WORKSPACE_ID);
    await act(async () => pendingRevalidate.resolve());
    expect(backend.getMeeting).not.toHaveBeenCalledWith("m-sync-a");
    expect(screen.queryByDisplayValue("Reajuste anual")).toBeNull();
    expect(document.querySelector('[data-highlighted="true"]')).toBeNull();
  });

  it("limita a seleção a 5 reuniões e descarta resultado e resposta tardios na troca de escopo do componente", async () => {
    const user = userEvent.setup();
    const many: SearchHit[] = Array.from({ length: 6 }, (_, i) => ({
      ...HITS[0],
      meetingId: `m-${i}`,
      meetingTitle: `Reunião ${i}`,
      segmentId: `seg-${i}`,
    })) as SearchHit[];
    let resolveSearch: (hits: SearchHit[]) => void = () => {};
    let resolveAsk: (a: MeetingAnswer) => void = () => {};
    const props = {
      codexConnected: true,
      onSearch: vi.fn(
        () =>
          new Promise<SearchHit[]>((resolve) => {
            resolveSearch = resolve;
          }),
      ),
      onAsk: vi.fn(
        () =>
          new Promise<MeetingAnswer>((resolve) => {
            resolveAsk = resolve;
          }),
      ),
      onOpenSource: vi.fn(async () => true),
      onOpenSettings: vi.fn(),
    };
    const { rerender } = render(<WorkspaceSearchView {...props} scopeKey="A|ws#1" />);
    await user.type(screen.getByLabelText(/^Buscar trechos/i), "reajuste");
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
    await act(async () => resolveSearch(structuredClone(many)));
    for (let i = 0; i < 5; i++) {
      await user.click(
        screen.getByRole("checkbox", { name: new RegExp(`Selecionar Reunião ${i}$`) }),
      );
    }
    expect(screen.getByRole("checkbox", { name: /Selecionar Reunião 5$/ })).toBeDisabled();
    expect(screen.getByText(/5 de 5 reuniões selecionadas/i)).toBeInTheDocument();

    // Resposta em voo atravessa A → B → A: descartada; resultados e seleção também.
    await user.type(screen.getByLabelText(/Pergunta sobre as reuniões selecionadas/i), "Reajuste?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    rerender(<WorkspaceSearchView {...props} scopeKey="B|ws#2" />);
    rerender(<WorkspaceSearchView {...props} scopeKey="A|ws#3" />);
    await act(async () => resolveAsk(structuredClone(TWO_SOURCES)));
    expect(
      screen.queryByText("O reajuste será revisto em março e fica atrelado ao IPCA."),
    ).toBeNull();
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Busca em voo também é descartada após a troca.
    await user.type(screen.getByLabelText(/^Buscar trechos/i), "reajuste");
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
    rerender(<WorkspaceSearchView {...props} scopeKey="A|ws#4" />);
    await act(async () => resolveSearch(structuredClone(many)));
    expect(screen.queryByRole("checkbox")).toBeNull();

    // Desconectar o Codex limpa a resposta exibida, mas mantém os resultados da busca.
    await user.type(screen.getByLabelText(/^Buscar trechos/i), "reajuste");
    await user.click(screen.getByRole("button", { name: /^Buscar$/i }));
    await act(async () => resolveSearch(structuredClone(HITS)));
    await user.click(screen.getByRole("checkbox", { name: /Selecionar Reajuste anual/i }));
    await user.type(screen.getByLabelText(/Pergunta sobre as reuniões selecionadas/i), "Reajuste?");
    await user.click(screen.getByRole("button", { name: /^Perguntar$/i }));
    await act(async () => resolveAsk(structuredClone(TWO_SOURCES)));
    expect(
      screen.getByText("O reajuste será revisto em março e fica atrelado ao IPCA."),
    ).toBeInTheDocument();
    rerender(<WorkspaceSearchView {...props} scopeKey="A|ws#4" codexConnected={false} />);
    expect(
      screen.queryByText("O reajuste será revisto em março e fica atrelado ao IPCA."),
    ).toBeNull();
    expect(screen.getByText("A cláusula de reajuste será revista em março.")).toBeInTheDocument();
  });

  it("não oferece a busca sem conta Pauta ou sem workspace ativo", async () => {
    for (const status of [READY_STATUS, { ...READY_STATUS, account: accountFor(null) }]) {
      const { backend } = createMockBackend(status, [MEETING_A]);
      Object.assign(backend, { searchWorkspace: vi.fn(async () => structuredClone(HITS)) });
      render(<App backend={backend} />);
      expect(await screen.findByText("Reajuste anual")).toBeInTheDocument();
      expect(screen.queryByRole("button", { name: /Buscar nas reuniões/i })).toBeNull();
      cleanup();
    }
  });
});

describe("Pauta Desktop UI (Spec 007 — Automações)", () => {
  const scope = {
    workspaceId: "00000000-0000-7000-8000-0000000000aa",
    userId: "00000000-0000-7000-8000-000000000001",
    apiBaseUrl: "http://127.0.0.1:3000",
  };
  const otherWorkspace = "00000000-0000-7000-8000-0000000000bb";
  const rule: AutomationRule = {
    id: "00000000-0000-7000-8000-000000000002",
    workspaceId: scope.workspaceId,
    name: "Notificar decisões",
    action: "webhook",
    meetingType: null,
    requiresDecision: true,
    requiresActionItem: false,
    enabled: true,
    revision: 1,
    webhookOrigin: "https://receiver.example",
    clickup: null,
  };
  const run: AutomationRun = {
    id: "00000000-0000-7000-8000-000000000003",
    meetingId: "m-sync",
    meetingTitle: "Planejamento do piloto",
    summaryVersionId: "summary-1",
    summaryRevision: 3,
    ruleId: rule.id,
    ruleRevision: 1,
    action: "clickup",
    actionItemId: "item-1",
    status: "pending_approval",
    canApprove: true,
    clickup: { workspaceId: "101", listId: "202", assigneeId: null },
    webhookOrigin: null,
    createdAt: "2026-12-07T10:00:00.000Z",
    approvedAt: null,
    delivery: null,
  };
  const delivered: AutomationRun = {
    ...run,
    status: "approved",
    canApprove: false,
    approvedAt: "2026-12-07T10:01:00.000Z",
    delivery: {
      status: "delivered",
      attempts: 1,
      code: null,
      httpStatus: 200,
      endedAt: "2026-12-07T10:01:00.000Z",
      externalTaskId: "task_007",
    },
  };

  function setup(role: WorkspaceRole, withMeeting = false) {
    let workspaceId = scope.workspaceId;
    const status = (): AppStatus => ({
      ...READY_STATUS,
      account: {
        connected: true,
        sessionExpired: false,
        apiBaseUrl: scope.apiBaseUrl,
        userId: scope.userId,
        userEmail: "owner@example.com",
        userName: "Pessoa sintética",
        activeWorkspaceId: workspaceId,
        activeWorkspaceName: workspaceId === otherWorkspace ? "Time B" : "Time A",
        activeWorkspaceRole: role,
        pendingSyncCount: 0,
        lastSyncedAt: null,
      },
    });
    const oldMeeting: MeetingDetailDto = {
      meeting: {
        id: "previous-meeting",
        title: "Reunião anterior",
        status: "transcribed",
        failedStage: null,
        mode: "live",
        startedAt: "2026-12-07T09:00:00.000Z",
        endedAt: "2026-12-07T09:15:00.000Z",
        durationMs: 900_000,
        interrupted: false,
        gapCount: 0,
        segmentCount: 0,
      },
      segments: [],
      gaps: [],
      notes: "",
      latestSummary: null,
    };
    const { backend } = createMockBackend(status(), withMeeting ? [oldMeeting] : []);
    backend.getAppStatus = vi.fn(async () => status());
    backend.pautaListWorkspaces = vi.fn(async () => [
      { id: scope.workspaceId, name: "Time A", slug: "time-a", role },
      { id: otherWorkspace, name: "Time B", slug: "time-b", role },
    ]);
    backend.pautaSelectWorkspace = vi.fn(async (id) => {
      if (id) {
        workspaceId = id;
        backend.listMeetings = vi.fn(async () => []);
      }
      return null;
    });
    const automations = {
      listRules: vi.fn(async () => ({ items: [] as AutomationRule[], nextCursor: null })),
      saveRule: vi.fn(async () => ({ rule })),
      listRuns: vi.fn<
        (...args: unknown[]) => Promise<{ items: AutomationRun[]; nextCursor: string | null }>
      >(async () => ({ items: [run], nextCursor: null })),
      review: vi.fn(async () => ({ run, actionItemTitle: "Preparar checklist do piloto" })),
      approve: vi.fn(async () => ({ run: delivered })),
    };
    Object.assign(backend, { automations });
    const user = userEvent.setup();
    render(<App backend={backend} />);
    async function open() {
      await user.click(await screen.findByRole("button", { name: "Automações" }));
    }
    return { user, automations, open };
  }

  it("cria uma regra webhook e preserva as credenciais salvas ao editar", async () => {
    const { user, automations, open } = setup("owner");
    await open();
    await user.click(screen.getByRole("button", { name: "Regras" }));
    await user.click(await screen.findByRole("button", { name: "Nova regra" }));
    await user.type(screen.getByLabelText("Nome da regra"), rule.name);
    await user.type(screen.getByLabelText("Destino HTTPS"), "https://receiver.example/events");
    const secret = screen.getByLabelText("Segredo de assinatura");
    expect(secret).toHaveAttribute("type", "password");
    await user.type(secret, "CANARIO_SINTETICO_WEBHOOK_DESKTOP_007");
    await user.click(screen.getByRole("checkbox", { name: "Exige decisão confirmada" }));
    await user.click(screen.getByRole("button", { name: "Salvar regra" }));
    expect(automations.saveRule).toHaveBeenCalledWith(scope, null, {
      name: rule.name,
      action: "webhook",
      meetingType: null,
      requiresDecision: true,
      requiresActionItem: false,
      enabled: true,
      webhook: {
        url: "https://receiver.example/events",
        signingSecret: "CANARIO_SINTETICO_WEBHOOK_DESKTOP_007",
      },
    });

    await user.click(await screen.findByRole("button", { name: `Editar ${rule.name}` }));
    expect(screen.queryByLabelText("Segredo de assinatura")).toBeNull();
    await user.click(screen.getByRole("checkbox", { name: "Regra ativa" }));
    await user.click(screen.getByRole("button", { name: "Salvar regra" }));
    expect(automations.saveRule).toHaveBeenLastCalledWith(
      scope,
      { id: rule.id, revision: 1 },
      {
        name: rule.name,
        action: "webhook",
        meetingType: null,
        requiresDecision: true,
        requiresActionItem: false,
        enabled: false,
      },
    );
  });

  it("revisa a ação ClickUp, exige responsável e mostra a entrega", async () => {
    const { user, automations, open } = setup("member");
    await open();
    expect(screen.queryByRole("button", { name: "Regras" })).toBeNull();
    await user.click(await screen.findByRole("button", { name: `Revisar ${run.meetingTitle}` }));
    expect(await screen.findByText("Preparar checklist do piloto")).toBeInTheDocument();
    expect(automations.review).toHaveBeenCalledWith(scope, run.id);
    const approve = screen.getByRole("button", { name: "Aprovar envio" });
    expect(approve).toBeDisabled();
    expect(automations.approve).not.toHaveBeenCalled();
    await user.type(screen.getByLabelText("ID do responsável no ClickUp"), "404");
    await user.click(approve);
    expect(automations.approve).toHaveBeenCalledWith(scope, run.id, "404");
    expect(await screen.findByText("Entregue")).toBeInTheDocument();
    expect(screen.getByText("task_007")).toBeInTheDocument();
  });

  it("descarta uma revisão tardia ao trocar de workspace e impede a aprovação pelo escopo antigo", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.nat().map((id) => `Tarefa privada ${id}`),
        fc.boolean(),
        async (title, withMeeting) => {
          const { user, automations, open } = setup("member", withMeeting);
          let resolveReview: (value: { run: AutomationRun; actionItemTitle: string }) => void =
            () => {};
          automations.review.mockImplementationOnce(
            () =>
              new Promise((resolve) => {
                resolveReview = resolve;
              }),
          );
          automations.listRuns.mockImplementation(async (requestedScope) => ({
            items: (requestedScope as typeof scope).workspaceId === scope.workspaceId ? [run] : [],
            nextCursor: null,
          }));
          try {
            if (withMeeting) {
              await user.click(await screen.findByText("Reunião anterior"));
              expect(await screen.findByLabelText(/Anotações manuais/i)).toBeInTheDocument();
            }
            await open();
            await user.click(
              await screen.findByRole("button", { name: `Revisar ${run.meetingTitle}` }),
            );
            await user.click(screen.getByRole("button", { name: /Ajustes/i }));
            const select = await screen.findByLabelText(/Workspace ativo/i);
            await user.selectOptions(select, otherWorkspace);
            await waitFor(() =>
              expect(automations.listRuns).toHaveBeenCalledWith(
                { ...scope, workspaceId: otherWorkspace },
                undefined,
              ),
            );
            await user.keyboard("{Escape}");
            await act(async () => resolveReview({ run, actionItemTitle: title }));
            expect(screen.queryByText(title)).not.toBeInTheDocument();
            expect(screen.queryByRole("button", { name: "Aprovar envio" })).toBeNull();
            expect(automations.approve).not.toHaveBeenCalled();
          } finally {
            cleanup();
          }
        },
      ),
      {
        numRuns: 2,
        examples: [
          ["Tarefa privada A", true],
          ["Tarefa privada B", false],
        ],
      },
    );
  });
});
