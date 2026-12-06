import type { DeepgramRegion, SttProvider } from "@pauta/shared";
import {
  AlertTriangle,
  Check,
  Cloud,
  Cpu,
  Download,
  KeyRound,
  Mic,
  RotateCcw,
  ShieldCheck,
  Trash2,
} from "lucide-react";
import { useEffect, useState } from "react";
import {
  type AudioDevice,
  type DesktopBackend,
  type DownloadProgress,
  extractErrorMessage,
  type ModelInfo,
} from "../lib/backend.ts";
import { dbfsToMeterPercent, formatBytesMb } from "../lib/format.ts";
import { Button, PautaLogo, ProgressBar } from "./ui/Primitives.tsx";

interface OnboardingWizardProps {
  backend: DesktopBackend;
  initialConsent: boolean;
  initialMicId: string | null;
  sttProvider: SttProvider;
  deepgramRegion: DeepgramRegion;
  deepgramDiarize: boolean;
  hasDeepgramApiKey: boolean;
  model: ModelInfo;
  downloadProgress: DownloadProgress | null;
  modelError: string | null;
  onProviderChange: (provider: SttProvider) => Promise<void>;
  onRegionChange: (region: DeepgramRegion) => Promise<void>;
  onDiarizeChange: (enabled: boolean) => Promise<void>;
  onSaveApiKey: (apiKey: string) => Promise<void>;
  onDeleteApiKey: () => Promise<void>;
  onComplete: () => void;
}

export function OnboardingWizard({
  backend,
  initialConsent,
  initialMicId,
  sttProvider,
  deepgramRegion,
  deepgramDiarize,
  hasDeepgramApiKey,
  model,
  downloadProgress,
  modelError,
  onProviderChange,
  onRegionChange,
  onDiarizeChange,
  onSaveApiKey,
  onDeleteApiKey,
  onComplete,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(() => (initialConsent ? 3 : 1));
  const [consentChecked, setConsentChecked] = useState(initialConsent);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [selectedMic, setSelectedMic] = useState<string>(initialMicId ?? "");
  const [meterPct, setMeterPct] = useState<number>(0);
  const [apiKeyInput, setApiKeyInput] = useState("");
  const [localError, setLocalError] = useState<string | null>(null);
  const [busy, setBusy] = useState(false);

  useEffect(() => {
    if (step !== 2) return;
    let active = true;

    void backend
      .listMicrophones()
      .then((list) => {
        if (!active) return;
        setDevices(list);
        if (!selectedMic && list.length > 0) {
          const def = list.find((d) => d.isDefault) ?? list[0];
          if (def) setSelectedMic(def.id);
        }
      })
      .catch((err) => {
        if (active) setLocalError(extractErrorMessage(err));
      });

    return () => {
      active = false;
    };
  }, [backend, selectedMic, step]);

  useEffect(() => {
    if (step !== 2) return;
    let active = true;
    const poll = () => {
      void backend
        .measureMicrophoneLevel(selectedMic || null, 200)
        .then((level) => {
          if (active) setMeterPct(dbfsToMeterPercent(level.rmsDbfs));
        })
        .catch(() => {
          if (active) setMeterPct(0);
        });
    };
    poll();
    const timer = window.setInterval(poll, 450);
    return () => {
      active = false;
      window.clearInterval(timer);
    };
  }, [backend, selectedMic, step]);

  const handleStep1Next = async () => {
    if (!consentChecked) return;
    setBusy(true);
    setLocalError(null);
    try {
      await backend.acceptConsent();
      setStep(2);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleStep2Next = async () => {
    setBusy(true);
    setLocalError(null);
    try {
      if (selectedMic) {
        await backend.setMicrophone(selectedMic);
      }
      setStep(3);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDownload = async () => {
    setLocalError(null);
    try {
      await backend.startModelDownload();
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    }
  };

  const handleCancelDownload = async () => {
    try {
      await backend.cancelModelDownload();
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    }
  };

  const handleVerify = async () => {
    setBusy(true);
    setLocalError(null);
    try {
      await backend.verifyModel();
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectProvider = async (next: SttProvider) => {
    setBusy(true);
    setLocalError(null);
    try {
      await onProviderChange(next);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSaveApiKey = async () => {
    const trimmed = apiKeyInput.trim();
    if (!trimmed) return;
    setBusy(true);
    setLocalError(null);
    try {
      await onSaveApiKey(trimmed);
      setApiKeyInput("");
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleDeleteApiKey = async () => {
    setBusy(true);
    setLocalError(null);
    try {
      await onDeleteApiKey();
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleSelectRegion = async (next: DeepgramRegion) => {
    setBusy(true);
    setLocalError(null);
    try {
      await onRegionChange(next);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const handleToggleDiarize = async (enabled: boolean) => {
    setBusy(true);
    setLocalError(null);
    try {
      await onDiarizeChange(enabled);
    } catch (err) {
      setLocalError(extractErrorMessage(err));
    } finally {
      setBusy(false);
    }
  };

  const totalBytes = downloadProgress?.totalBytes ?? model.approxSizeBytes;
  const downloadedBytes = downloadProgress?.downloadedBytes ?? 0;
  const progressPct =
    totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
  const displayError = modelError ?? localError;
  const canComplete =
    !busy &&
    (sttProvider === "deepgram"
      ? hasDeepgramApiKey
      : model.status === "ready" && !model.downloading);

  const stepNames = ["Consentimento", "Microfone", "Transcrição"] as const;

  return (
    <div className="flex min-h-full flex-col items-center justify-center bg-[var(--bg-canvas)] p-6">
      <div className="w-full max-w-[480px] rounded-[14px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] p-7">
        <div className="flex items-center justify-between">
          <div className="flex items-center gap-2 text-[var(--text-primary)]">
            <PautaLogo size={20} />
            <span className="text-[15px] font-semibold tracking-[-0.03em]">pauta</span>
          </div>
          <span className="font-mono-tabular text-xs text-[var(--text-muted)]">
            Passo {step} de 3 · {stepNames[step - 1]}
          </span>
        </div>

        <div className="mt-4 flex gap-1.5">
          {[1, 2, 3].map((idx) => (
            <div
              key={idx}
              className={`h-1 flex-1 rounded-full transition-colors ${
                idx <= step ? "bg-[var(--action-primary)]" : "bg-[var(--bg-subtle)]"
              }`}
            />
          ))}
        </div>

        {step === 1 && (
          <div className="mt-6">
            <div className="flex items-center gap-2 text-[var(--text-primary)]">
              <ShieldCheck className="h-4 w-4 text-[var(--text-secondary)]" />
              <h1 className="text-lg font-semibold tracking-[-0.02em]">Aviso de captura sem bot</h1>
            </div>
            <p className="mt-2.5 text-sm leading-relaxed text-[var(--text-secondary)]">
              O Pauta grava o seu microfone e o áudio do sistema via loopback do Windows — sem
              entrar como bot na chamada. O loopback captura{" "}
              <strong className="font-medium text-[var(--text-primary)]">
                todo o som reproduzido no computador
              </strong>
              , não apenas o aplicativo da reunião.
            </p>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
              Tudo é transcrito localmente no seu PC e o áudio temporário é descartado
              automaticamente ao encerrar.
            </p>

            <label className="mt-5 flex cursor-pointer items-start gap-3 rounded-[10px] border border-[var(--border-strong)] bg-[var(--bg-canvas)] p-3.5 text-sm text-[var(--text-primary)]">
              <input
                type="checkbox"
                checked={consentChecked}
                onChange={(e) => setConsentChecked(e.target.checked)}
                className="mt-0.5 h-4 w-4 accent-[var(--action-primary)]"
              />
              <span>
                Entendo que o loopback capta todo o áudio do sistema e sou responsável por avisar os
                participantes da reunião.
              </span>
            </label>

            {displayError && (
              <p role="alert" className="mt-3 text-xs text-[var(--danger)]">
                {displayError}
              </p>
            )}

            <div className="mt-6 flex justify-end">
              <Button
                variant="primary"
                disabled={!consentChecked || busy}
                onClick={handleStep1Next}
              >
                Avançar
              </Button>
            </div>
          </div>
        )}

        {step === 2 && (
          <div className="mt-6">
            <div className="flex items-center gap-2 text-[var(--text-primary)]">
              <Mic className="h-4 w-4 text-[var(--text-secondary)]" />
              <h1 className="text-lg font-semibold tracking-[-0.02em]">Escolha seu microfone</h1>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
              Selecione o microfone físico que você usa em chamadas. Evite cabos virtuais mudos.
            </p>

            <div className="mt-4">
              <label
                htmlFor="onboarding-mic-select"
                className="block text-xs font-medium text-[var(--text-secondary)]"
              >
                Dispositivo de entrada (Windows)
              </label>
              <select
                id="onboarding-mic-select"
                value={selectedMic}
                onChange={(e) => setSelectedMic(e.target.value)}
                className="mt-1.5 h-9 w-full rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)]"
              >
                {devices.length === 0 && <option value="">Padrão do Windows</option>}
                {devices.map((dev) => (
                  <option key={dev.id} value={dev.id}>
                    {dev.name}
                    {dev.isDefault ? " (padrão)" : ""}
                  </option>
                ))}
              </select>
            </div>

            <div className="mt-4 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-3.5">
              <div className="flex items-center justify-between text-xs">
                <span className="text-[var(--text-secondary)]">
                  Fale algo para confirmar que o microfone está ativo
                </span>
                <span className="font-mono-tabular text-[var(--text-muted)]">{meterPct}%</span>
              </div>
              <div className="mt-2.5 flex h-2.5 gap-1">
                {[6, 12, 18, 25, 31, 37, 43, 50, 56, 62, 68, 75, 81, 87, 93, 100].map(
                  (threshold) => {
                    const activeBar = meterPct >= threshold - 5;
                    return (
                      <div
                        key={threshold}
                        className={`flex-1 rounded-[2px] transition-colors duration-100 ${
                          activeBar ? "bg-[var(--action-primary)]" : "bg-[var(--bg-subtle)]"
                        }`}
                      />
                    );
                  },
                )}
              </div>
            </div>

            {displayError && (
              <p role="alert" className="mt-3 text-xs text-[var(--danger)]">
                {displayError}
              </p>
            )}

            <div className="mt-6 flex justify-between">
              <Button variant="secondary" onClick={() => setStep(1)} disabled={busy}>
                Voltar
              </Button>
              <Button variant="primary" onClick={handleStep2Next} disabled={busy}>
                Avançar
              </Button>
            </div>
          </div>
        )}

        {step === 3 && (
          <div className="mt-6">
            <div className="flex items-center gap-2 text-[var(--text-primary)]">
              {sttProvider === "deepgram" ? (
                <Cloud className="h-4 w-4 text-[var(--text-secondary)]" />
              ) : (
                <Download className="h-4 w-4 text-[var(--text-secondary)]" />
              )}
              <h1 className="text-lg font-semibold tracking-[-0.02em]">Motor de transcrição</h1>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
              Escolha entre rodar 100% offline no seu PC ou usar sua própria chave da Deepgram
              Nova-3 na nuvem.
            </p>

            <div className="mt-4 grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={busy || model.downloading}
                onClick={() => void handleSelectProvider("local_whisper")}
                className={`rounded-[10px] border p-3 text-left text-xs transition-colors ${
                  sttProvider === "local_whisper"
                    ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                    : "border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                }`}
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <Cpu className="h-3.5 w-3.5" />
                  Local (Whisper {model.name})
                </div>
                <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Grátis · 100% offline após download
                </div>
              </button>
              <button
                type="button"
                disabled={busy || model.downloading}
                onClick={() => void handleSelectProvider("deepgram")}
                className={`rounded-[10px] border p-3 text-left text-xs transition-colors ${
                  sttProvider === "deepgram"
                    ? "border-[var(--action-primary)] bg-[var(--bg-subtle)] text-[var(--text-primary)]"
                    : "border-[var(--border-strong)] bg-[var(--bg-canvas)] text-[var(--text-secondary)]"
                }`}
              >
                <div className="flex items-center gap-1.5 font-medium">
                  <Cloud className="h-3.5 w-3.5" />
                  Nuvem (Deepgram Nova-3)
                </div>
                <div className="mt-1 text-[11px] text-[var(--text-muted)]">
                  Sua API key · baixa latência em pt-BR
                </div>
              </button>
            </div>

            {sttProvider === "local_whisper" ? (
              <div className="mt-4 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4">
                {model.status === "ready" ? (
                  <div className="flex items-center gap-2.5 text-sm font-medium text-[var(--success)]">
                    <span className="inline-flex h-5 w-5 items-center justify-center rounded-full bg-[var(--success-tint)]">
                      <Check className="h-3.5 w-3.5" />
                    </span>
                    <span>SHA-256 verificado · modo offline pronto</span>
                  </div>
                ) : model.downloading ? (
                  <div>
                    <div className="flex items-center justify-between text-xs">
                      <span className="font-medium text-[var(--text-primary)]">
                        Baixando modelo…
                      </span>
                      <span className="font-mono-tabular text-[var(--text-muted)]">
                        {progressPct}% · {formatBytesMb(downloadedBytes)} /{" "}
                        {formatBytesMb(totalBytes)}
                      </span>
                    </div>
                    <div className="mt-2.5">
                      <ProgressBar value={progressPct} />
                    </div>
                    <div className="mt-3 flex justify-end">
                      <Button variant="secondary" size="sm" onClick={handleCancelDownload}>
                        Cancelar
                      </Button>
                    </div>
                  </div>
                ) : model.status === "unverified" ? (
                  <div className="flex items-center justify-between gap-3">
                    <span className="text-xs text-[var(--text-secondary)]">
                      Arquivo encontrado. Falta validar a integridade SHA-256.
                    </span>
                    <Button variant="secondary" size="sm" onClick={handleVerify} disabled={busy}>
                      Verificar SHA-256
                    </Button>
                  </div>
                ) : (
                  <div className="flex items-center justify-between gap-3">
                    <div>
                      <p className="text-sm font-medium text-[var(--text-primary)]">
                        ggml-{model.name}.bin
                      </p>
                      <p className="font-mono-tabular text-xs text-[var(--text-muted)]">
                        ~{formatBytesMb(model.approxSizeBytes)} · verificação SHA-256 automática
                      </p>
                    </div>
                    <Button variant="primary" size="sm" onClick={handleDownload}>
                      Baixar modelo {model.name}
                    </Button>
                  </div>
                )}
              </div>
            ) : (
              <div className="mt-4 space-y-3 rounded-[10px] border border-[var(--border-subtle)] bg-[var(--bg-canvas)] p-4 text-xs">
                <div className="rounded-[8px] border border-[var(--border-strong)] bg-[var(--warning-tint)] p-2.5 text-[var(--warning)]">
                  <strong>Aviso de privacidade:</strong> no modo nuvem, o áudio da reunião é enviado
                  para o servidor da Deepgram com{" "}
                  <code className="font-mono-tabular">mip_opt_out=true</code> ativo por padrão. Sua
                  chave fica salva apenas no cofre do Windows.
                </div>

                <div>
                  <label
                    htmlFor="onboarding-dg-key"
                    className="block font-medium text-[var(--text-secondary)]"
                  >
                    API key da Deepgram
                  </label>
                  {hasDeepgramApiKey ? (
                    <div className="mt-1.5 flex items-center justify-between gap-2 rounded-[6px] border border-[var(--border-subtle)] bg-[var(--bg-surface)] px-3 py-2">
                      <span className="inline-flex items-center gap-1.5 font-medium text-[var(--success)]">
                        <KeyRound className="h-3.5 w-3.5" />
                        Chave salva no cofre do Windows
                      </span>
                      <Button
                        variant="ghost"
                        size="sm"
                        disabled={busy}
                        onClick={() => void handleDeleteApiKey()}
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        Remover chave
                      </Button>
                    </div>
                  ) : (
                    <div className="mt-1.5 flex gap-2">
                      <input
                        id="onboarding-dg-key"
                        type="password"
                        autoComplete="off"
                        value={apiKeyInput}
                        onChange={(e) => setApiKeyInput(e.target.value)}
                        placeholder="Cole sua chave da Deepgram"
                        className="h-9 flex-1 rounded-[6px] border border-[var(--border-strong)] bg-[var(--bg-surface)] px-3 text-sm text-[var(--text-primary)] placeholder:text-[var(--text-muted)]"
                      />
                      <Button
                        variant="primary"
                        size="sm"
                        disabled={busy || apiKeyInput.trim().length === 0}
                        onClick={() => void handleSaveApiKey()}
                      >
                        Salvar chave
                      </Button>
                    </div>
                  )}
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
                          disabled={busy}
                          onClick={() => void handleSelectRegion(reg)}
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
                      disabled={busy}
                      onChange={(e) => void handleToggleDiarize(e.target.checked)}
                      className="h-3.5 w-3.5 accent-[var(--action-primary)]"
                    />
                    <span>Diarização (falantes)</span>
                  </label>
                </div>
              </div>
            )}

            {displayError && (
              <div
                role="alert"
                className="mt-3 flex items-start justify-between gap-3 rounded-[10px] border border-[var(--danger)] bg-[var(--danger-tint)] p-3 text-xs text-[var(--danger)]"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{displayError}</span>
                </div>
                {sttProvider === "local_whisper" && (
                  <Button variant="secondary" size="sm" onClick={handleDownload}>
                    <RotateCcw className="h-3.5 w-3.5" />
                    Tentar novamente
                  </Button>
                )}
              </div>
            )}

            <div className="mt-6 flex justify-between">
              <Button variant="secondary" onClick={() => setStep(2)} disabled={model.downloading}>
                Voltar
              </Button>
              <Button variant="primary" disabled={!canComplete} onClick={onComplete}>
                Concluir
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
