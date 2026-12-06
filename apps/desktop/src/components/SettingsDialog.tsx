import { Check, X } from "lucide-react";
import type { AudioDevice, ModelInfo, TranscriptionMode } from "../lib/backend.ts";
import type { ThemePreference } from "../lib/theme.ts";
import { Button } from "./ui/Primitives.tsx";

interface SettingsDialogProps {
  open: boolean;
  devices: AudioDevice[];
  selectedMicId: string;
  mode: TranscriptionMode;
  theme: ThemePreference;
  model: ModelInfo;
  errorMessage: string | null;
  verifying?: boolean;
  onSelectMic: (id: string) => void;
  onModeChange: (mode: TranscriptionMode) => void;
  onThemeChange: (theme: ThemePreference) => void;
  onVerifyModel: () => void;
  onClose: () => void;
}

export function SettingsDialog({
  open,
  devices,
  selectedMicId,
  mode,
  theme,
  model,
  errorMessage,
  verifying = false,
  onSelectMic,
  onModeChange,
  onThemeChange,
  onVerifyModel,
  onClose,
}: SettingsDialogProps) {
  if (!open) return null;

  return (
    <div
      role="dialog"
      aria-modal="true"
      aria-labelledby="settings-dialog-title"
      className="fixed inset-0 z-50 flex items-center justify-center bg-black/35 p-4"
    >
      <div className="w-full max-w-[480px] rounded-[14px] border border-[var(--border-strong)] bg-[var(--bg-surface)] p-6 shadow-lg">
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
            onClick={onClose}
            className="rounded-[6px] p-1 text-[var(--text-muted)] hover:bg-[var(--bg-subtle)] hover:text-[var(--text-primary)]"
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
          <Button variant="primary" onClick={onClose}>
            Fechar
          </Button>
        </div>
      </div>
    </div>
  );
}
