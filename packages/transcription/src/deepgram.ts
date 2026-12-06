import type { DeepgramRegion, SttProvider } from "@pauta/shared";

export const MAX_DEEPGRAM_RECOVERY_RATE = 1.2;

export interface DeepgramConfig {
  region: DeepgramRegion;
  language: "pt-BR" | "pt";
  multichannel: boolean;
  diarize: boolean;
  interimResults: boolean;
  endpointingMs: number;
  utteranceEndMs: number;
  smartFormat: boolean;
  mipOptOut: boolean;
  recoveryRate: number;
}

const REGION_ENDPOINTS: Record<DeepgramRegion, string> = {
  us: "wss://api.deepgram.com/v1/listen",
  eu: "wss://api.eu.deepgram.com/v1/listen",
};

export function createDefaultDeepgramConfig(): DeepgramConfig {
  return {
    region: "us",
    language: "pt-BR",
    multichannel: true,
    diarize: false,
    interimResults: true,
    endpointingMs: 300,
    utteranceEndMs: 1000,
    smartFormat: true,
    mipOptOut: true,
    recoveryRate: 1.2,
  };
}

export function assertCloudProviderAllowed(provider: SttProvider): void {
  if (provider !== "deepgram") {
    throw new Error(
      "INV-04: transcrição na nuvem bloqueada enquanto o provedor selecionado for local_whisper",
    );
  }
}

export function buildDeepgramListenUrl(config: DeepgramConfig): string {
  if (
    !Number.isFinite(config.recoveryRate) ||
    config.recoveryRate < 1.0 ||
    config.recoveryRate > MAX_DEEPGRAM_RECOVERY_RATE
  ) {
    throw new Error(
      `recoveryRate inválido (${config.recoveryRate}): deve estar entre 1.0 e ${MAX_DEEPGRAM_RECOVERY_RATE}`,
    );
  }
  if (!Number.isFinite(config.endpointingMs) || config.endpointingMs < 0) {
    throw new Error(`endpointingMs inválido: ${config.endpointingMs}`);
  }
  if (!Number.isFinite(config.utteranceEndMs) || config.utteranceEndMs < 0) {
    throw new Error(`utteranceEndMs inválido: ${config.utteranceEndMs}`);
  }

  const base = REGION_ENDPOINTS[config.region];
  const url = new URL(base);
  const channels = config.multichannel ? 2 : 1;

  url.searchParams.set("model", "nova-3");
  url.searchParams.set("language", config.language);
  url.searchParams.set("encoding", "linear16");
  url.searchParams.set("sample_rate", "16000");
  url.searchParams.set("channels", String(channels));
  if (config.multichannel) {
    url.searchParams.set("multichannel", "true");
  }
  if (config.diarize) {
    url.searchParams.set("diarize_model", "latest");
  }
  if (config.interimResults) {
    url.searchParams.set("interim_results", "true");
    url.searchParams.set(
      "utterance_end_ms",
      String(Math.max(1000, Math.min(5000, Math.trunc(config.utteranceEndMs)))),
    );
  }
  url.searchParams.set("endpointing", String(Math.max(10, Math.trunc(config.endpointingMs))));
  if (config.smartFormat) {
    url.searchParams.set("smart_format", "true");
  }
  if (config.mipOptOut) {
    url.searchParams.set("mip_opt_out", "true");
  }

  return url.toString();
}

export function calculateBillableDurationMs(audioDurationMs: number, channels: 1 | 2): number {
  if (!Number.isFinite(audioDurationMs) || audioDurationMs < 0) {
    throw new Error(`audioDurationMs inválido: ${audioDurationMs}`);
  }
  return Math.round(audioDurationMs) * channels;
}
