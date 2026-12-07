import type { DeepgramRegion, SttProvider } from "@pauta/shared";
import {
  Building2,
  Check,
  Cloud,
  Cpu,
  ExternalLink,
  KeyRound,
  LogOut,
  RefreshCw,
  Sparkles,
  Trash2,
  X,
} from "lucide-react";
import { useEffect, useRef, useState } from "react";
import type {
  AudioDevice,
  ModelInfo,
  PautaAccountStatus,
  SyncReport,
  TranscriptionMode,
  WorkspaceSummary,
} from "../lib/backend.ts";
import type { ThemePreference } from "../lib/theme.ts";
import { Button, useModalFocus } from "./ui/Primitives.tsx";

const DEFAULT_PAUTA_API_URL = "http://127.0.0.1:3001";

const CHATGPT_MANAGE_USAGE_URL = "https://chatgpt.com/#settings/Account";
const FIRST_LOGIN_NOTICE_KEY = "pauta.codex_first_login_notice_dismissed";

function isFirstLoginNoticeDismissed(): boolean {
  try {
    return window.localStorage.getItem(FIRST_LOGIN_NOTICE_KEY) === "1";
  } catch {
    return false;
  }
}

function dismissFirstLoginNoticeStorage(): void {
  try {
    window.localStorage.setItem(FIRST_LOGIN_NOTICE_KEY, "1");
  } catch {
    // Ignora storage indisponível.
  }
}

interface SettingsDialogProps {
  open: boolean;
  devices: AudioDevice[];
  selectedMicId: string;
  mode: TranscriptionMode;
  sttProvider: SttProvider;
  deepgramRegion: DeepgramRegion;
  deepgramDiarize: boolean;
  hasDeepgramApiKey: boolean;
  codexConnected: boolean;
  codexAccountLabel: string | null;
  account?: PautaAccountStatus | null;
  workspaces?: WorkspaceSummary[];
  theme: ThemePreference;
  model: ModelInfo;
  errorMessage: string | null;
  verifying?: boolean;
  onSelectMic: (id: string) => void;
  onModeChange: (mode: TranscriptionMode) => void;
  onProviderChange: (provider: SttProvider) => void;
  onRegionChange: (region: DeepgramRegion) => void;
  onDiarizeChange: (enabled: boolean) => void;
  onSaveApiKey: (apiKey: string) => Promise<void>;
  onDeleteApiKey: () => Promise<void>;
  onStartCodexLogin: () => Promise<void>;
  onDisconnectCodex: () => Promise<void>;
  onPautaLogin?: (apiBaseUrl: string, email: string, password: string) => Promise<void>;
  onPautaRegister?: (
    apiBaseUrl: string,
    name: string,
    email: string,
    password: string,
  ) => Promise<void>;
  onPautaLogout?: () => Promise<void>;
  onCreateWorkspace?: (name: string, slug: string) => Promise<void>;
  onSelectWorkspace?: (workspaceId: string | null) => Promise<void>;
  onSyncNow?: () => Promise<SyncReport | null>;
  onThemeChange: (theme: ThemePreference) => void;
  onVerifyModel: () => void;
  onClose: () => void;
}

export function SettingsDialog({
  open,
  devices,
  selectedMicId,
  mode,
  sttProvider,
  deepgramRegion,
  deepgramDiarize,
  hasDeepgramApiKey,
  codexConnected,
  codexAccountLabel,
  account = null,
  workspaces = [],
  theme,
  model,
  errorMessage,
  verifying = false,
  onSelectMic,
  onModeChange,
  onProviderChange,
  onRegionChange,
  onDiarizeChange,
  onSaveApiKey,
  onDeleteApiKey,
  onStartCodexLogin,
  onDisconnectCodex,
  onPautaLogin,
  onPautaRegister,
  onPautaLogout,
  onCreateWorkspace,
  onSelectWorkspace,
  onSyncNow,
  onThemeChange,
  onVerifyModel,
  onClose,
}: SettingsDialogProps) {
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [savingKey, setSavingKey] = useState(false);
  const [codexBusy, setCodexBusy] = useState(false);
  const [accountMode, setAccountMode] = useState<"login" | "register">("login");
  const [serverUrl, setServerUrl] = useState(account?.apiBaseUrl ?? DEFAULT_PAUTA_API_URL);
  const [accountName, setAccountName] = useState("");
  const [accountEmail, setAccountEmail] = useState(account?.userEmail ?? "");
  const [accountPassword, setAccountPassword] = useState("");
  const [newWsName, setNewWsName] = useState("");
  const [newWsSlug, setNewWsSlug] = useState("");
  const [accountBusy, setAccountBusy] = useState(false);
  const [syncNotice, setSyncNotice] = useState<string | null>(null);
  const [firstLoginNoticeDismissed, setFirstLoginNoticeDismissed] = useState<boolean>(() =>
    isFirstLoginNoticeDismissed(),
  );
  const panelRef = useRef<HTMLDivElement | null>(null);
  const busy = savingKey || codexBusy || accountBusy || verifying;

  useModalFocus(panelRef, open);

  useEffect(() => {
    if (!open || busy) return;
    const onKey = (e: KeyboardEvent) => {
      if (e.key === "Escape") {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener("keydown", onKey);
    return () => window.removeEventListener("keydown", onKey);
  }, [busy, onClose, open]);

  if (!open) return null;

  const handleSaveKey = async () => {
    const trimmed = apiKeyInput.trim();
    if (!trimmed) return;
    setSavingKey(true);
    try {
      await onSaveApiKey(trimmed);
      setApiKeyInput("");
    } catch {
      // Erro exibido pelo dialog; preserva o texto digitado para o usuário corrigir.
    } finally {
      setSavingKey(false);
    }
  };

  const handleDeleteKey = async () => {
    setSavingKey(true);
    try {
      await onDeleteApiKey();
    } finally {
      setSavingKey(false);
    }
  };

  const handleStartCodexLogin = async () => {
    setCodexBusy(true);
    try {
      await onStartCodexLogin();
    } catch {
      // Erro exibido pelo dialog via settingsError.
    } finally {
      setCodexBusy(false);
    }
  };

  const handleDisconnectCodex = async () => {
    setCodexBusy(true);
    try {
      await onDisconnectCodex();
    } catch {
      // Erro exibido pelo dialog via settingsError.
    } finally {
      setCodexBusy(false);
    }
  };

  const handleAccountSubmit = async () => {
    if (!onPautaLogin || !onPautaRegister) return;
    setAccountBusy(true);
    setSyncNotice(null);
    try {
      if (accountMode === "register") {
        await onPautaRegister(
          serverUrl.trim(),
          accountName.trim(),
          accountEmail.trim(),
          accountPassword,
        );
      } else {
        await onPautaLogin(serverUrl.trim(), accountEmail.trim(), accountPassword);
      }
    } catch {
      // Erro exibido via errorMessage.
    } finally {
      setAccountPassword("");
      setAccountBusy(false);
    }
  };

  const handleCreateWorkspace = async () => {
    if (!onCreateWorkspace || !newWsName.trim() || !newWsSlug.trim()) return;
    setAccountBusy(true);
    setSyncNotice(null);
    try {
      await onCreateWorkspace(newWsName.trim(), newWsSlug.trim().toLowerCase());
      setNewWsName("");
      setNewWsSlug("");
    } catch {
      // Erro exibido via errorMessage.
    } finally {
      setAccountBusy(false);
    }
  };

  const handleSyncNow = async () => {
    if (!onSyncNow) return;
    setAccountBusy(true);
    setSyncNotice(null);
    try {
      const report = await onSyncNow();
      if (report?.connected) {
        setSyncNotice(
          `Sincronizado (${report.pushedMeetings} enviadas, ${report.pulledReadonly} compartilhadas).`,
        );
      }
    } catch {
      // Erro exibido via errorMessage.
    } finally {
      setAccountBusy(false);
    }
  };

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-dialog-title"
      className="animate-dialog-backdrop fixed inset-0 z-50 flex items-center justify-center bg-black/40 p-4 backdrop-blur-[3px]"
    >
      <div
        ref={panelRef}
        tabIndex={-1}
        className="animate-dialog-panel max-h-[90vh] w-full max-w-[520px] overflow-y-auto rounded-[16px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-6 shadow-[var(--shadow-dialog)] focus:outline-none"
      >
        <div className="flex items-center justify-between">
          <h2
            id="settings-dialog-title"
            className="text-[15px] font-semibold text-[var(--text-primary)]"
          >
            Ajustes
          </h2>
          <button
            type="button"
            aria-label="Fechar ajustes"
            disabled={busy}
            onClick={() => {
              if (!busy) onClose();
            }}
            className="rounded-[6px] p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)] disabled:cursor-not-allowed disabled:opacity-45"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        <div className="mt-5 space-y-4">
          <div>
            <label
              htmlFor="settings-mic-select"
              className="block text-xs font-medium text-[var(--text-secondary)]"
            >
              Microfone padrão
            </label>
            <select
              id="settings-mic-select"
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

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">
              Provedor de transcrição
            </span>
            <div className="mt-1.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => onProviderChange("local_whisper")}
                className={`flex h-9 items-center justify-center gap-1.5 rounded-[6px] border px-3 text-xs font-medium ${
                  sttProvider === "local_whisper"
                    ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                    : "border-[var(--border-strong)] text-[var(--text-secondary)]"
                }`}
              >
                <Cpu className="h-3.5 w-3.5" />
                Local (Whisper {model.name})
              </button>
              <button
                type="button"
                onClick={() => onProviderChange("deepgram")}
                className={`flex h-9 items-center justify-center gap-1.5 rounded-[6px] border px-3 text-xs font-medium ${
                  sttProvider === "deepgram"
                    ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                    : "border-[var(--border-strong)] text-[var(--text-secondary)]"
                }`}
              >
                <Cloud className="h-3.5 w-3.5" />
                Nuvem (Deepgram Nova-3)
              </button>
            </div>
          </div>

          {sttProvider === "deepgram" ? (
            <div className="space-y-3 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
              <p className="text-[var(--text-secondary)]">
                Na nuvem, o áudio é enviado à Deepgram com{" "}
                <code className="font-mono-tabular">mip_opt_out=true</code>. A chave fica salva
                apenas no cofre do Windows e nunca é reexibida.
              </p>

              <div>
                <label
                  htmlFor="settings-dg-key"
                  className="block font-medium text-[var(--text-secondary)]"
                >
                  API key da Deepgram
                </label>
                {hasDeepgramApiKey && (
                  <div className="mt-1.5 flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-1.5">
                    <span className="inline-flex items-center gap-1.5 font-medium text-[var(--success)]">
                      <KeyRound className="h-3.5 w-3.5" />
                      Chave salva no cofre do Windows
                    </span>
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={savingKey}
                      onClick={() => void handleDeleteKey()}
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      Remover chave
                    </Button>
                  </div>
                )}
                <div className="mt-1.5 flex gap-2">
                  <input
                    id="settings-dg-key"
                    type="password"
                    autoComplete="off"
                    value={apiKeyInput}
                    onChange={(e) => setApiKeyInput(e.target.value)}
                    placeholder={
                      hasDeepgramApiKey
                        ? "Digite uma nova chave para substituir"
                        : "Cole sua chave da Deepgram"
                    }
                    className="h-9 flex-1 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                  />
                  <Button
                    variant="secondary"
                    size="sm"
                    disabled={savingKey || apiKeyInput.trim().length === 0}
                    onClick={() => void handleSaveKey()}
                  >
                    {hasDeepgramApiKey ? "Substituir" : "Salvar chave"}
                  </Button>
                </div>
              </div>

              <div className="grid grid-cols-2 gap-2">
                <div>
                  <span className="block font-medium text-[var(--text-secondary)]">Região</span>
                  <div className="mt-1 grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["us", "EUA"],
                        ["eu", "UE"],
                      ] as const
                    ).map(([reg, label]) => (
                      <button
                        key={reg}
                        type="button"
                        onClick={() => onRegionChange(reg)}
                        className={`h-8 rounded-[6px] border text-xs font-medium ${
                          deepgramRegion === reg
                            ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                            : "border-[var(--border-strong)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                </div>

                <label className="flex cursor-pointer items-center gap-2 self-end rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[var(--text-primary)]">
                  <input
                    type="checkbox"
                    checked={deepgramDiarize}
                    onChange={(e) => onDiarizeChange(e.target.checked)}
                    className="h-3.5 w-3.5 accent-[var(--action-primary)]"
                  />
                  <span>Diarização (falantes)</span>
                </label>
              </div>
            </div>
          ) : (
            <div>
              <span className="block text-xs font-medium text-[var(--text-secondary)]">
                Modo padrão de transcrição
              </span>
              <div className="mt-1.5 grid grid-cols-2 gap-2">
                {(
                  [
                    ["live", "Ao vivo"],
                    ["post_meeting", "Processar ao encerrar"],
                  ] as const
                ).map(([value, label]) => (
                  <button
                    key={value}
                    type="button"
                    onClick={() => onModeChange(value)}
                    className={`h-9 rounded-[6px] border px-3 text-xs font-medium ${
                      mode === value
                        ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                        : "border-[var(--border-strong)] text-[var(--text-secondary)]"
                    }`}
                  >
                    {label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <Sparkles className="h-3.5 w-3.5" />
                Resumo estruturado (Codex / ChatGPT)
              </span>
              {codexConnected && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--success)]">
                  <Check className="h-3 w-3" />
                  Using ChatGPT plan
                </span>
              )}
            </div>

            <p className="mt-1.5 text-[var(--text-secondary)]">
              Ao gerar um resumo, apenas o texto da transcrição e das notas manuais é enviado ao
              Codex — nunca áudio. Nada sai do dispositivo sem você clicar em{" "}
              <strong>Gerar resumo</strong>.
            </p>

            {codexConnected ? (
              <div className="mt-3 space-y-2">
                {!firstLoginNoticeDismissed && (
                  <div
                    role="status"
                    className="flex items-start justify-between gap-2 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px] text-[var(--text-primary)]"
                  >
                    <span>
                      <strong>You're using your ChatGPT plan.</strong> O uso de resumos consome a
                      cota da sua assinatura conectada.
                    </span>
                    <button
                      type="button"
                      onClick={() => {
                        dismissFirstLoginNoticeStorage();
                        setFirstLoginNoticeDismissed(true);
                      }}
                      className="shrink-0 font-medium text-[var(--text-secondary)] underline underline-offset-2 hover:text-[var(--text-primary)]"
                    >
                      Entendi
                    </button>
                  </div>
                )}
                {codexAccountLabel && codexAccountLabel !== "ChatGPT plan" && (
                  <p className="text-[11px] text-[var(--text-muted)]">
                    Conta conectada:{" "}
                    <strong className="text-[var(--text-primary)]">{codexAccountLabel}</strong>
                  </p>
                )}
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <a
                    href={CHATGPT_MANAGE_USAGE_URL}
                    target="_blank"
                    rel="noopener noreferrer"
                    className="inline-flex items-center gap-1 text-xs font-medium text-[var(--text-primary)] underline underline-offset-2 hover:opacity-80"
                  >
                    Manage usage
                    <ExternalLink className="h-3 w-3" />
                  </a>
                  <Button
                    variant="ghost"
                    size="sm"
                    disabled={codexBusy}
                    onClick={() => void handleDisconnectCodex()}
                  >
                    <LogOut className="h-3.5 w-3.5" />
                    Desconectar
                  </Button>
                </div>
              </div>
            ) : (
              <div className="mt-3 space-y-2.5">
                <p className="rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2 text-[11px] text-[var(--text-secondary)]">
                  O login abre o navegador oficial da OpenAI (PKCE S256) e salva os tokens apenas no
                  cofre do Windows.
                </p>
                <div className="flex justify-end">
                  <Button
                    variant="primary"
                    size="sm"
                    disabled={codexBusy}
                    onClick={() => void handleStartCodexLogin()}
                  >
                    {codexBusy ? "Conectando…" : "Continue with ChatGPT"}
                  </Button>
                </div>
              </div>
            )}
          </div>

          <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="inline-flex items-center gap-1.5 font-medium text-[var(--text-primary)]">
                <Building2 className="h-3.5 w-3.5" />
                Conta e Workspace (sincronização opcional)
              </span>
              {account?.connected && (
                <span className="inline-flex items-center gap-1 rounded-full bg-[var(--bg-subtle)] px-2 py-0.5 text-[11px] font-medium text-[var(--success)]">
                  <Check className="h-3 w-3" />
                  Conectado
                </span>
              )}
            </div>

            <p className="mt-1.5 text-[var(--text-secondary)]">
              Sem conta conectada, o Pauta opera 100% local sem nenhuma chamada de rede (INV-04).
              Conecte-se para sincronizar seu histórico e compartilhar reuniões com o time.
            </p>

            {account?.sessionExpired && !account.connected && (
              <div
                role="status"
                className="mt-2.5 rounded-[6px] border border-[var(--warning)] bg-[var(--warning-tint)] px-2.5 py-2 text-[11px] text-[var(--warning)]"
              >
                Sua sessão expirou. Entre novamente para retomar a sincronização — seus dados locais
                e a fila pendente foram preservados.
              </div>
            )}

            {account?.connected ? (
              <div className="mt-3 space-y-3">
                <div className="flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-2.5 py-2">
                  <div className="min-w-0">
                    <div className="truncate font-medium text-[var(--text-primary)]">
                      {account.userName || account.userEmail}
                    </div>
                    <div className="truncate text-[11px] text-[var(--text-muted)]">
                      {account.userEmail} · {account.apiBaseUrl}
                    </div>
                  </div>
                  {onPautaLogout && (
                    <Button
                      variant="ghost"
                      size="sm"
                      disabled={accountBusy}
                      onClick={() => {
                        setAccountBusy(true);
                        void onPautaLogout().finally(() => setAccountBusy(false));
                      }}
                    >
                      <LogOut className="h-3.5 w-3.5" />
                      Sair
                    </Button>
                  )}
                </div>

                <div>
                  <label
                    htmlFor="settings-workspace-select"
                    className="block font-medium text-[var(--text-secondary)]"
                  >
                    Workspace ativo
                  </label>
                  <select
                    id="settings-workspace-select"
                    value={account.activeWorkspaceId ?? ""}
                    disabled={accountBusy}
                    onChange={(e) => {
                      const id = e.target.value;
                      if (!onSelectWorkspace) return;
                      setAccountBusy(true);
                      void onSelectWorkspace(id ? id : null).finally(() => setAccountBusy(false));
                    }}
                    className="mt-1 h-9 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-xs text-[var(--text-primary)]"
                  >
                    <option value="">Nenhum workspace selecionado (modo local)</option>
                    {workspaces.map((ws) => (
                      <option key={ws.id} value={ws.id}>
                        {ws.name} ({ws.role})
                      </option>
                    ))}
                  </select>
                </div>

                {onCreateWorkspace && (
                  <div className="grid grid-cols-[1fr_1fr_auto] gap-1.5">
                    <input
                      aria-label="Nome do novo workspace"
                      type="text"
                      value={newWsName}
                      onChange={(e) => setNewWsName(e.target.value)}
                      placeholder="Nome do workspace"
                      className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                    />
                    <input
                      aria-label="Slug do novo workspace"
                      type="text"
                      value={newWsSlug}
                      onChange={(e) => setNewWsSlug(e.target.value)}
                      placeholder="slug-do-time"
                      className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                    />
                    <Button
                      variant="secondary"
                      size="sm"
                      disabled={accountBusy || !newWsName.trim() || !newWsSlug.trim()}
                      onClick={() => void handleCreateWorkspace()}
                    >
                      Criar
                    </Button>
                  </div>
                )}

                <div className="flex flex-wrap items-center justify-between gap-2">
                  <span className="text-[11px] text-[var(--text-muted)]">
                    {account.pendingSyncCount > 0
                      ? `${account.pendingSyncCount} item(ns) na fila de sincronização`
                      : account.lastSyncedAt
                        ? "Histórico sincronizado"
                        : "Pronto para sincronizar"}
                  </span>
                  {onSyncNow && (
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={accountBusy || !account.activeWorkspaceId}
                      onClick={() => void handleSyncNow()}
                    >
                      <RefreshCw className={`h-3.5 w-3.5 ${accountBusy ? "animate-spin" : ""}`} />
                      {accountBusy ? "Sincronizando…" : "Sincronizar agora"}
                    </Button>
                  )}
                </div>

                {syncNotice && (
                  <p role="status" className="text-[11px] font-medium text-[var(--success)]">
                    {syncNotice}
                  </p>
                )}
              </div>
            ) : (
              onPautaLogin &&
              onPautaRegister && (
                <div className="mt-3 space-y-2.5">
                  <div className="grid grid-cols-2 gap-1.5">
                    {(
                      [
                        ["login", "Entrar"],
                        ["register", "Criar conta"],
                      ] as const
                    ).map(([m, label]) => (
                      <button
                        key={m}
                        type="button"
                        onClick={() => setAccountMode(m)}
                        className={`h-8 rounded-[6px] border text-xs font-medium ${
                          accountMode === m
                            ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                            : "border-[var(--border-strong)] text-[var(--text-secondary)]"
                        }`}
                      >
                        {label}
                      </button>
                    ))}
                  </div>
                  <input
                    aria-label="URL do servidor Pauta"
                    type="url"
                    value={serverUrl}
                    onChange={(e) => setServerUrl(e.target.value)}
                    placeholder="https://api.seu-servidor.com ou http://127.0.0.1:3001"
                    className="h-8 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                  />
                  {accountMode === "register" && (
                    <input
                      aria-label="Seu nome"
                      type="text"
                      value={accountName}
                      onChange={(e) => setAccountName(e.target.value)}
                      placeholder="Seu nome"
                      className="h-8 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                    />
                  )}
                  <div className="grid grid-cols-2 gap-1.5">
                    <input
                      aria-label="E-mail da conta Pauta"
                      type="email"
                      value={accountEmail}
                      onChange={(e) => setAccountEmail(e.target.value)}
                      placeholder="voce@empresa.com"
                      className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                    />
                    <input
                      aria-label="Senha da conta Pauta"
                      type="password"
                      autoComplete="off"
                      value={accountPassword}
                      onChange={(e) => setAccountPassword(e.target.value)}
                      placeholder="Senha (mín. 10 caracteres)"
                      className="h-8 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-2.5 text-xs text-[var(--text-primary)]"
                    />
                  </div>
                  <div className="flex justify-end">
                    <Button
                      variant="primary"
                      size="sm"
                      disabled={
                        accountBusy ||
                        !serverUrl.trim() ||
                        !accountEmail.trim() ||
                        accountPassword.length < 10 ||
                        (accountMode === "register" && !accountName.trim())
                      }
                      onClick={() => void handleAccountSubmit()}
                    >
                      {accountBusy
                        ? "Conectando…"
                        : accountMode === "register"
                          ? "Criar conta Pauta"
                          : "Entrar na conta Pauta"}
                    </Button>
                  </div>
                </div>
              )
            )}
          </div>

          <div>
            <span className="block text-xs font-medium text-[var(--text-secondary)]">Tema</span>
            <div className="mt-1.5 grid grid-cols-3 gap-2">
              {(
                [
                  ["system", "Sistema"],
                  ["light", "Claro"],
                  ["dark", "Escuro"],
                ] as const
              ).map(([value, label]) => (
                <button
                  key={value}
                  type="button"
                  onClick={() => onThemeChange(value)}
                  className={`h-9 rounded-[6px] border px-3 text-xs font-medium ${
                    theme === value
                      ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                      : "border-[var(--border-strong)] text-[var(--text-secondary)]"
                  }`}
                >
                  {label}
                </button>
              ))}
            </div>
          </div>

          <div className="rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5 text-xs">
            <div className="flex items-center justify-between gap-2">
              <span className="font-medium text-[var(--text-primary)]">
                Modelo Whisper {model.name}
              </span>
              {model.status === "ready" ? (
                <span className="inline-flex items-center gap-1 font-medium text-[var(--success)]">
                  <Check className="h-3.5 w-3.5" />
                  Verificado (offline)
                </span>
              ) : (
                <span className="text-[var(--warning)]">{model.status}</span>
              )}
            </div>
            <p className="font-mono-tabular mt-1.5 truncate text-[11px] text-[var(--text-muted)]">
              {model.path}
            </p>
            <div className="mt-2.5 flex justify-end">
              <Button variant="secondary" size="sm" onClick={onVerifyModel} disabled={verifying}>
                {verifying ? "Verificando…" : "Verificar SHA-256"}
              </Button>
            </div>
          </div>

          {errorMessage && (
            <div
              role="alert"
              className="rounded-[8px] border border-[var(--danger)] bg-[var(--danger-tint)] px-3 py-2 text-xs text-[var(--danger)]"
            >
              {errorMessage}
            </div>
          )}
        </div>

        <div className="mt-6 flex justify-end">
          <Button
            variant="primary"
            disabled={busy}
            onClick={() => {
              if (!busy) onClose();
            }}
          >
            Fechar
          </Button>
        </div>
      </div>
    </div>
  );
}
