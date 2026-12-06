import { AlertTriangle, Check, Download, Mic, RotateCcw, ShieldCheck } from "lucide-react";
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
  model: ModelInfo;
  downloadProgress: DownloadProgress | null;
  modelError: string | null;
  onComplete: () => void;
}

export function OnboardingWizard({
  backend,
  initialConsent,
  initialMicId,
  model,
  downloadProgress,
  modelError,
  onComplete,
}: OnboardingWizardProps) {
  const [step, setStep] = useState<1 | 2 | 3>(() => (initialConsent ? 3 : 1));
  const [consentChecked, setConsentChecked] = useState(initialConsent);
  const [devices, setDevices] = useState<AudioDevice[]>([]);
  const [selectedMic, setSelectedMic] = useState<string>(initialMicId ?? "");
  const [meterPct, setMeterPct] = useState<number>(0);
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

  const totalBytes = downloadProgress?.totalBytes ?? model.approxSizeBytes;
  const downloadedBytes = downloadProgress?.downloadedBytes ?? 0;
  const progressPct =
    totalBytes > 0 ? Math.min(100, Math.round((downloadedBytes / totalBytes) * 100)) : 0;
  const displayError = modelError ?? localError;

  const stepNames = ["Consentimento", "Microfone", "Modelo local"] as const;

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
              <Download className="h-4 w-4 text-[var(--text-secondary)]" />
              <h1 className="text-lg font-semibold tracking-[-0.02em]">
                Modelo Whisper {model.name} (pt-BR)
              </h1>
            </div>
            <p className="mt-2 text-sm leading-relaxed text-[var(--text-secondary)]">
              Baixe o modelo uma única vez ({formatBytesMb(model.approxSizeBytes)}). Depois de
              verificar o SHA-256, captura e transcrição rodam 100% sem internet.
            </p>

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
                    <span className="font-medium text-[var(--text-primary)]">Baixando modelo…</span>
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

            {displayError && (
              <div
                role="alert"
                className="mt-3 flex items-start justify-between gap-3 rounded-[10px] border border-[var(--danger)] bg-[var(--danger-tint)] p-3 text-xs text-[var(--danger)]"
              >
                <div className="flex items-start gap-2">
                  <AlertTriangle className="mt-0.5 h-3.5 w-3.5 shrink-0" />
                  <span>{displayError}</span>
                </div>
                <Button variant="secondary" size="sm" onClick={handleDownload}>
                  <RotateCcw className="h-3.5 w-3.5" />
                  Tentar novamente
                </Button>
              </div>
            )}

            <div className="mt-6 flex justify-between">
              <Button variant="secondary" onClick={() => setStep(2)} disabled={model.downloading}>
                Voltar
              </Button>
              <Button
                variant="primary"
                disabled={model.status !== "ready" || model.downloading}
                onClick={onComplete}
              >
                Concluir
              </Button>
            </div>
          </div>
        )}
      </div>
    </div>
  );
}
