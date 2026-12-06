import type {
  AudioSource,
  CaptureGap,
  DeepgramRegion,
  Meeting,
  MeetingFailureStage,
  MeetingStatus,
  SttProvider,
  TranscriptSegment,
} from "@pauta/shared";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type TranscriptionMode = "live" | "post_meeting";
export type ModelStatus = "not_installed" | "unverified" | "ready";
export type SummaryTemplateKind = "technical" | "commercial" | "management" | "custom";
export type ActionItemStatus = "pending_review" | "confirmed" | "dismissed";

export interface SummaryTemplate {
  id: string;
  kind: SummaryTemplateKind;
  name: string;
  instructions: string;
}

export interface SummaryDecision {
  id: string;
  text: string;
  segmentIds: string[];
  status: ActionItemStatus;
}

export interface SummaryActionItem {
  id: string;
  title: string;
  assignee: string | null;
  dueDate: string | null;
  segmentIds: string[];
  status: ActionItemStatus;
}

export interface SummaryVersion {
  id: string;
  meetingId: string;
  templateId: string;
  summary: string;
  decisions: SummaryDecision[];
  actionItems: SummaryActionItem[];
  openQuestions: string[];
  topics: string[];
  createdAt: string;
}

export interface CodexStatus {
  connected: boolean;
  accountLabel: string | null;
  codexAvailable: boolean;
}

export interface ModelInfo {
  name: string;
  status: ModelStatus;
  approxSizeBytes: number;
  path: string;
  downloading: boolean;
  engineAvailable: boolean;
}

export interface AppStatus {
  consentAccepted: boolean;
  microphoneId: string | null;
  transcriptionMode: TranscriptionMode;
  sttProvider: SttProvider;
  deepgramRegion: DeepgramRegion;
  deepgramDiarize: boolean;
  hasDeepgramApiKey: boolean;
  codexConnected: boolean;
  codexAccountLabel: string | null;
  model: ModelInfo;
  activeMeetingId: string | null;
}

export interface AudioDevice {
  id: string;
  name: string;
  isDefault: boolean;
}

export interface SignalLevel {
  rmsDbfs: number;
  peakDbfs: number;
}

export interface DownloadProgress {
  downloadedBytes: number;
  totalBytes: number | null;
}

export interface CommandError {
  code: string;
  message: string;
}

export interface MeetingDto extends Meeting {
  status: MeetingStatus;
  failedStage: MeetingFailureStage | null;
  mode: TranscriptionMode;
  interrupted: boolean;
  segmentCount: number;
}

export interface MeetingDetailDto {
  meeting: MeetingDto;
  segments: TranscriptSegment[];
  gaps: CaptureGap[];
  notes: string;
  latestSummary: SummaryVersion | null;
}

export interface StartRecordingRequest {
  title?: string;
  microphoneId?: string;
  mode?: TranscriptionMode;
  sttProvider?: SttProvider;
}

export interface GapEventPayload {
  meetingId: string;
  gap: CaptureGap;
}

export interface SegmentsEventPayload {
  meetingId: string;
  segments: TranscriptSegment[];
}

export interface PartialEventPayload {
  meetingId: string;
  segment: TranscriptSegment;
}

export interface ReconnectingEventPayload {
  meetingId: string;
  reconnecting: boolean;
}

export interface LevelEventPayload {
  source: AudioSource;
  level: SignalLevel;
}

export interface DesktopBackend {
  getAppStatus(): Promise<AppStatus>;
  acceptConsent(): Promise<void>;
  listMicrophones(): Promise<AudioDevice[]>;
  measureMicrophoneLevel(deviceId?: string | null, durationMs?: number): Promise<SignalLevel>;
  setMicrophone(deviceId: string): Promise<void>;
  setTranscriptionMode(mode: TranscriptionMode): Promise<void>;
  setSttProvider(provider: SttProvider): Promise<void>;
  setDeepgramRegion(region: DeepgramRegion): Promise<void>;
  setDeepgramDiarize(enabled: boolean): Promise<void>;
  setDeepgramApiKey(apiKey: string): Promise<void>;
  deleteDeepgramApiKey(): Promise<void>;
  getCodexStatus(): Promise<CodexStatus>;
  startCodexLogin(): Promise<CodexStatus>;
  disconnectCodex(): Promise<void>;
  saveMeetingNotes(meetingId: string, content: string): Promise<void>;
  listSummaryTemplates(): Promise<SummaryTemplate[]>;
  saveCustomTemplate(
    id: string | null,
    name: string,
    instructions: string,
  ): Promise<SummaryTemplate>;
  generateMeetingSummary(meetingId: string, templateId: string): Promise<SummaryVersion>;
  updateActionItem(
    id: string,
    title: string,
    assignee: string | null,
    dueDate: string | null,
    status: ActionItemStatus,
  ): Promise<void>;
  updateDecisionStatus(id: string, status: ActionItemStatus): Promise<void>;
  getModelStatus(): Promise<ModelInfo>;
  verifyModel(): Promise<ModelInfo>;
  startModelDownload(): Promise<ModelInfo>;
  cancelModelDownload(): Promise<void>;
  startRecording(request: StartRecordingRequest): Promise<MeetingDto>;
  pauseRecording(): Promise<MeetingDto>;
  resumeRecording(): Promise<MeetingDto>;
  recordingElapsedMs(): Promise<number | null>;
  stopRecording(): Promise<MeetingDto>;
  retryMeeting(id: string): Promise<MeetingDto>;
  listMeetings(): Promise<MeetingDto[]>;
  getMeeting(id: string): Promise<MeetingDetailDto>;
  renameMeeting(id: string, title: string): Promise<MeetingDto>;
  deleteMeeting(id: string): Promise<boolean>;
  focusMain(): Promise<void>;
  onMeetingStatus(cb: (meeting: MeetingDto) => void): Promise<UnlistenFn>;
  onCaptureGap(cb: (payload: GapEventPayload) => void): Promise<UnlistenFn>;
  onCaptureLevel(cb: (payload: LevelEventPayload) => void): Promise<UnlistenFn>;
  onTranscriptSegments(cb: (payload: SegmentsEventPayload) => void): Promise<UnlistenFn>;
  onTranscriptPartial(cb: (payload: PartialEventPayload) => void): Promise<UnlistenFn>;
  onSttReconnecting(cb: (payload: ReconnectingEventPayload) => void): Promise<UnlistenFn>;
  onModelProgress(cb: (progress: DownloadProgress) => void): Promise<UnlistenFn>;
  onModelStatus(cb: (info: ModelInfo) => void): Promise<UnlistenFn>;
  onModelError(cb: (err: CommandError) => void): Promise<UnlistenFn>;
}

export function extractErrorMessage(err: unknown): string {
  if (typeof err === "object" && err !== null && "message" in err) {
    const msg = (err as { message?: unknown }).message;
    if (typeof msg === "string" && msg.trim().length > 0) {
      return msg;
    }
  }
  if (typeof err === "string" && err.trim().length > 0) {
    return err;
  }
  return "Não foi possível concluir a operação.";
}

export function extractErrorCode(err: unknown): string | null {
  if (typeof err === "object" && err !== null && "code" in err) {
    const code = (err as { code?: unknown }).code;
    if (typeof code === "string" && code.trim().length > 0) {
      return code;
    }
  }
  return null;
}

export function createTauriBackend(): DesktopBackend {
  return {
    getAppStatus: () => invoke<AppStatus>("get_app_status"),
    acceptConsent: () => invoke<void>("accept_consent"),
    listMicrophones: () => invoke<AudioDevice[]>("list_microphones"),
    measureMicrophoneLevel: (deviceId, durationMs) =>
      invoke<SignalLevel>("measure_microphone_level", {
        deviceId: deviceId ?? null,
        durationMs: durationMs ?? 250,
      }),
    setMicrophone: (deviceId) => invoke<void>("set_microphone", { deviceId }),
    setTranscriptionMode: (mode) => invoke<void>("set_transcription_mode", { mode }),
    setSttProvider: (provider) => invoke<void>("set_stt_provider", { provider }),
    setDeepgramRegion: (region) => invoke<void>("set_deepgram_region", { region }),
    setDeepgramDiarize: (enabled) => invoke<void>("set_deepgram_diarize", { enabled }),
    setDeepgramApiKey: (apiKey) => invoke<void>("set_deepgram_api_key", { apiKey }),
    deleteDeepgramApiKey: () => invoke<void>("delete_deepgram_api_key"),
    getCodexStatus: () => invoke<CodexStatus>("get_codex_status"),
    startCodexLogin: () => invoke<CodexStatus>("start_codex_login"),
    disconnectCodex: () => invoke<void>("disconnect_codex"),
    saveMeetingNotes: (meetingId, content) =>
      invoke<void>("save_meeting_notes", { meetingId, content }),
    listSummaryTemplates: () => invoke<SummaryTemplate[]>("list_summary_templates"),
    saveCustomTemplate: (id, name, instructions) =>
      invoke<SummaryTemplate>("save_custom_template", { id, name, instructions }),
    generateMeetingSummary: (meetingId, templateId) =>
      invoke<SummaryVersion>("generate_meeting_summary", { meetingId, templateId }),
    updateActionItem: (id, title, assignee, dueDate, status) =>
      invoke<void>("update_action_item", { id, title, assignee, dueDate, status }),
    updateDecisionStatus: (id, status) => invoke<void>("update_decision_status", { id, status }),
    getModelStatus: () => invoke<ModelInfo>("get_model_status"),
    verifyModel: () => invoke<ModelInfo>("verify_model"),
    startModelDownload: () => invoke<ModelInfo>("start_model_download"),
    cancelModelDownload: () => invoke<void>("cancel_model_download"),
    startRecording: (request) => invoke<MeetingDto>("start_recording", { request }),
    pauseRecording: () => invoke<MeetingDto>("pause_recording"),
    resumeRecording: () => invoke<MeetingDto>("resume_recording"),
    recordingElapsedMs: () => invoke<number | null>("recording_elapsed_ms"),
    stopRecording: () => invoke<MeetingDto>("stop_recording"),
    retryMeeting: (id) => invoke<MeetingDto>("retry_meeting", { id }),
    listMeetings: () => invoke<MeetingDto[]>("list_meetings"),
    getMeeting: (id) => invoke<MeetingDetailDto>("get_meeting", { id }),
    renameMeeting: (id, title) => invoke<MeetingDto>("rename_meeting", { id, title }),
    deleteMeeting: (id) => invoke<boolean>("delete_meeting", { id }),
    focusMain: () => invoke<void>("focus_main"),
    onMeetingStatus: (cb) => listen<MeetingDto>("meeting://status", (e) => cb(e.payload)),
    onCaptureGap: (cb) => listen<GapEventPayload>("capture://gap", (e) => cb(e.payload)),
    onCaptureLevel: (cb) => listen<LevelEventPayload>("capture://level", (e) => cb(e.payload)),
    onTranscriptSegments: (cb) =>
      listen<SegmentsEventPayload>("transcript://segments", (e) => cb(e.payload)),
    onTranscriptPartial: (cb) =>
      listen<PartialEventPayload>("transcript://partial", (e) => cb(e.payload)),
    onSttReconnecting: (cb) =>
      listen<ReconnectingEventPayload>("stt://reconnecting", (e) => cb(e.payload)),
    onModelProgress: (cb) => listen<DownloadProgress>("model://progress", (e) => cb(e.payload)),
    onModelStatus: (cb) => listen<ModelInfo>("model://status", (e) => cb(e.payload)),
    onModelError: (cb) => listen<CommandError>("model://error", (e) => cb(e.payload)),
  };
}
