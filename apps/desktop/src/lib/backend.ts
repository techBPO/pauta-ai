import type {
  AudioSource,
  AutomationReview,
  AutomationRule,
  AutomationRuleInput,
  AutomationRun,
  CaptureGap,
  DeepgramRegion,
  Meeting,
  MeetingFailureStage,
  MeetingStatus,
  MeetingVisibility,
  PaginatedResponse,
  SearchHit,
  SttProvider,
  TranscriptSegment,
  WorkspaceRole,
} from "@pauta/shared";
import { invoke } from "@tauri-apps/api/core";
import { listen, type UnlistenFn } from "@tauri-apps/api/event";

export type { MeetingVisibility, SearchHit, WorkspaceRole };
export type TranscriptionMode = "live" | "post_meeting";
export type ModelStatus = "not_installed" | "unverified" | "ready";
export type SummaryTemplateKind = "technical" | "commercial" | "management" | "custom";
export type ActionItemStatus = "pending_review" | "confirmed" | "dismissed";

export interface AutomationScope {
  apiBaseUrl: string;
  userId: string;
  workspaceId: string;
}

export interface AutomationBackend {
  listRules(scope: AutomationScope, cursor?: string): Promise<PaginatedResponse<AutomationRule>>;
  listRuns(scope: AutomationScope, cursor?: string): Promise<PaginatedResponse<AutomationRun>>;
  saveRule(
    scope: AutomationScope,
    current: Pick<AutomationRule, "id" | "revision"> | null,
    input: AutomationRuleInput,
  ): Promise<{ rule: AutomationRule }>;
  review(scope: AutomationScope, id: string): Promise<AutomationReview>;
  approve(
    scope: AutomationScope,
    id: string,
    clickupAssigneeId?: string,
  ): Promise<{ run: AutomationRun }>;
}

export interface PautaAccountStatus {
  connected: boolean;
  sessionExpired: boolean;
  apiBaseUrl: string | null;
  userId: string | null;
  userEmail: string | null;
  userName: string | null;
  activeWorkspaceId: string | null;
  activeWorkspaceName: string | null;
  activeWorkspaceRole: WorkspaceRole | null;
  pendingSyncCount: number;
  lastSyncedAt: string | null;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
}

export interface WorkspaceMember {
  userId: string;
  email: string;
  name: string;
  role: WorkspaceRole;
}

export interface AuthResult {
  userId: string;
  userEmail: string;
  userName: string;
  apiBaseUrl: string;
  workspaces: WorkspaceSummary[];
}

export interface SharingUpdateResult {
  visibility: MeetingVisibility;
  sharedWithUserIds: string[];
  syncRevision: number;
}

export interface SyncReport {
  connected: boolean;
  pushedMeetings: number;
  deletedRemote: number;
  pulledReadonly: number;
  purgedRevoked: number;
  purgedDeleted: number;
  conflicts: number;
  pendingRemaining: number;
}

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

export type MeetingAnswerStatus = "answered" | "insufficient_evidence";

/** Fonte de uma resposta; título e timestamp vêm da API, nunca do Codex. */
export interface MeetingCitation {
  label: string;
  meetingId: string;
  meetingTitle: string;
  segmentId: string;
  startMs: number;
  endMs: number;
}

export interface MeetingAnswer {
  status: MeetingAnswerStatus;
  answer: string | null;
  citations: MeetingCitation[];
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
  account?: PautaAccountStatus;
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
  workspaceId?: string | null;
  visibility?: MeetingVisibility;
  ownerId?: string | null;
  syncRevision?: number;
  syncedAt?: string | null;
  remoteReadonly?: boolean;
  syncConflict?: string | null;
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
  askMeetingQuestion?(meetingId: string, question: string): Promise<MeetingAnswer>;
  revalidateMeetingCitation?(meetingId: string, segmentId: string): Promise<void>;
  /** Busca textual global no workspace ativo; exige só a conta Pauta (Spec 006 — Fatia 2). */
  searchWorkspace?(query: string): Promise<SearchHit[]>;
  getSearchSource?(meetingId: string, segmentId: string): Promise<MeetingDetailDto>;
  /** Pergunta explícita sobre uma seleção de reuniões do workspace ativo. */
  askMeetingsQuestion?(meetingIds: string[], question: string): Promise<MeetingAnswer>;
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
  pautaGetAccountStatus?(): Promise<PautaAccountStatus>;
  automations?: AutomationBackend;
  pautaRegister?(
    apiBaseUrl: string,
    name: string,
    email: string,
    password: string,
  ): Promise<AuthResult>;
  pautaLogin?(apiBaseUrl: string, email: string, password: string): Promise<AuthResult>;
  pautaLogout?(): Promise<void>;
  pautaListWorkspaces?(): Promise<WorkspaceSummary[]>;
  pautaCreateWorkspace?(name: string, slug: string): Promise<WorkspaceSummary>;
  pautaSelectWorkspace?(workspaceId: string | null): Promise<WorkspaceSummary | null>;
  pautaListWorkspaceMembers?(workspaceId: string): Promise<WorkspaceMember[]>;
  pautaAddWorkspaceMember?(
    workspaceId: string,
    email: string,
    role: WorkspaceRole,
  ): Promise<WorkspaceMember>;
  pautaSyncNow?(): Promise<SyncReport>;
  pautaUpdateMeetingSharing?(
    meetingId: string,
    visibility: MeetingVisibility,
    sharedWithUserIds: string[],
  ): Promise<SharingUpdateResult>;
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
    askMeetingQuestion: (meetingId, question) =>
      invoke<MeetingAnswer>("ask_meeting_question", { meetingId, question }),
    revalidateMeetingCitation: (meetingId, segmentId) =>
      invoke<void>("revalidate_meeting_citation", { meetingId, segmentId }),
    searchWorkspace: (query) => invoke<SearchHit[]>("search_workspace", { query }),
    getSearchSource: (meetingId, segmentId) =>
      invoke<MeetingDetailDto>("get_search_source", { meetingId, segmentId }),
    askMeetingsQuestion: (meetingIds, question) =>
      invoke<MeetingAnswer>("ask_meetings_question", { meetingIds, question }),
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
    pautaGetAccountStatus: () => invoke<PautaAccountStatus>("pauta_get_account_status"),
    automations: {
      listRules: (scope, cursor) =>
        invoke("pauta_automation_request", { scope, request: { kind: "listRules", cursor } }),
      listRuns: (scope, cursor) =>
        invoke("pauta_automation_request", { scope, request: { kind: "listRuns", cursor } }),
      saveRule: (scope, current, input) =>
        invoke("pauta_automation_request", {
          scope,
          request: { kind: "saveRule", id: current?.id, baseRevision: current?.revision, input },
        }),
      review: (scope, id) =>
        invoke("pauta_automation_request", { scope, request: { kind: "review", id } }),
      approve: (scope, id, clickupAssigneeId) =>
        invoke("pauta_automation_request", {
          scope,
          request: { kind: "approve", id, clickupAssigneeId },
        }),
    },
    pautaRegister: (apiBaseUrl, name, email, password) =>
      invoke<AuthResult>("pauta_register", { apiBaseUrl, name, email, password }),
    pautaLogin: (apiBaseUrl, email, password) =>
      invoke<AuthResult>("pauta_login", { apiBaseUrl, email, password }),
    pautaLogout: () => invoke<void>("pauta_logout"),
    pautaListWorkspaces: () => invoke<WorkspaceSummary[]>("pauta_list_workspaces"),
    pautaCreateWorkspace: (name, slug) =>
      invoke<WorkspaceSummary>("pauta_create_workspace", { name, slug }),
    pautaSelectWorkspace: (workspaceId) =>
      invoke<WorkspaceSummary | null>("pauta_select_workspace", { workspaceId }),
    pautaListWorkspaceMembers: (workspaceId) =>
      invoke<WorkspaceMember[]>("pauta_list_workspace_members", { workspaceId }),
    pautaAddWorkspaceMember: (workspaceId, email, role) =>
      invoke<WorkspaceMember>("pauta_add_workspace_member", { workspaceId, email, role }),
    pautaSyncNow: () => invoke<SyncReport>("pauta_sync_now"),
    pautaUpdateMeetingSharing: (meetingId, visibility, sharedWithUserIds) =>
      invoke<SharingUpdateResult>("pauta_update_meeting_sharing", {
        meetingId,
        visibility,
        sharedWithUserIds,
      }),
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
