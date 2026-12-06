import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  assertCloudProviderAllowed,
  buildDeepgramListenUrl,
  calculateBillableDurationMs,
  createDefaultDeepgramConfig,
  MAX_DEEPGRAM_RECOVERY_RATE,
} from "./index.ts";

describe("Deepgram Nova-3 contracts (Spec 003)", () => {
  it("gera configuração padrão com mipOptOut=true, região us, multicanal e recoveryRate <= 1.2", () => {
    const cfg = createDefaultDeepgramConfig();
    expect(cfg.region).toBe("us");
    expect(cfg.mipOptOut).toBe(true);
    expect(cfg.multichannel).toBe(true);
    expect(cfg.diarize).toBe(false);
    expect(MAX_DEEPGRAM_RECOVERY_RATE).toBe(1.2);
    expect(cfg.recoveryRate).toBeLessThanOrEqual(MAX_DEEPGRAM_RECOVERY_RATE);
  });

  it("monta URL oficial Nova-3 pt-BR com mip_opt_out=true e diarize_model=latest (nunca diarize=true)", () => {
    const urlUs = buildDeepgramListenUrl(createDefaultDeepgramConfig());
    const parsedUs = new URL(urlUs);
    expect(parsedUs.origin).toBe("wss://api.deepgram.com");
    expect(parsedUs.pathname).toBe("/v1/listen");
    expect(parsedUs.searchParams.get("model")).toBe("nova-3");
    expect(parsedUs.searchParams.get("language")).toBe("pt-BR");
    expect(parsedUs.searchParams.get("encoding")).toBe("linear16");
    expect(parsedUs.searchParams.get("sample_rate")).toBe("16000");
    expect(parsedUs.searchParams.get("channels")).toBe("2");
    expect(parsedUs.searchParams.get("multichannel")).toBe("true");
    expect(parsedUs.searchParams.get("mip_opt_out")).toBe("true");
    expect(parsedUs.searchParams.get("diarize")).toBeNull();
    expect(parsedUs.searchParams.get("diarize_model")).toBeNull();

    const urlEuDiarize = buildDeepgramListenUrl({
      ...createDefaultDeepgramConfig(),
      region: "eu",
      diarize: true,
    });
    const parsedEu = new URL(urlEuDiarize);
    expect(parsedEu.origin).toBe("wss://api.eu.deepgram.com");
    expect(parsedEu.searchParams.get("diarize_model")).toBe("latest");
    expect(parsedEu.searchParams.get("diarize")).toBeNull();
  });

  it("rejeita recoveryRate acima do limite da spec (1.2x) e parâmetros numéricos não finitos", () => {
    for (const recoveryRate of [
      0.99,
      1.21,
      1.25,
      1.5,
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
    ]) {
      expect(() =>
        buildDeepgramListenUrl({
          ...createDefaultDeepgramConfig(),
          recoveryRate,
        }),
      ).toThrow();
    }

    for (const endpointingMs of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -10,
    ]) {
      expect(() =>
        buildDeepgramListenUrl({
          ...createDefaultDeepgramConfig(),
          endpointingMs,
        }),
      ).toThrow();
    }

    for (const utteranceEndMs of [
      Number.NaN,
      Number.POSITIVE_INFINITY,
      Number.NEGATIVE_INFINITY,
      -100,
    ]) {
      expect(() =>
        buildDeepgramListenUrl({
          ...createDefaultDeepgramConfig(),
          utteranceEndMs,
        }),
      ).toThrow();
    }
  });

  it("INV-04: bloqueia acesso à nuvem quando o provedor escolhido é local_whisper", () => {
    expect(() => assertCloudProviderAllowed("local_whisper")).toThrow();
    expect(() => assertCloudProviderAllowed("deepgram")).not.toThrow();
  });

  it("calcula duração faturável considerando canais e rejeita valores não finitos", () => {
    expect(calculateBillableDurationMs(60_000, 2)).toBe(120_000);
    expect(calculateBillableDurationMs(60_000, 1)).toBe(60_000);
    expect(calculateBillableDurationMs(0, 2)).toBe(0);
    expect(() => calculateBillableDurationMs(Number.NaN, 2)).toThrow();
    expect(() => calculateBillableDurationMs(Number.POSITIVE_INFINITY, 2)).toThrow();
    expect(() => calculateBillableDurationMs(Number.NEGATIVE_INFINITY, 2)).toThrow();
    expect(() => calculateBillableDurationMs(-100, 2)).toThrow();
  });

  it("propriedade INV-04 / INV-12: URL gerada aponta só para hosts oficiais, nunca usa diarize=true e mantém mip_opt_out=true por padrão", () => {
    fc.assert(
      fc.property(
        fc.constantFrom("us" as const, "eu" as const),
        fc.boolean(),
        fc.boolean(),
        fc.double({ min: 1.0, max: 1.2, noNaN: true }),
        (region, diarize, multichannel, recoveryRate) => {
          const url = buildDeepgramListenUrl({
            ...createDefaultDeepgramConfig(),
            region,
            diarize,
            multichannel,
            recoveryRate,
          });
          const parsed = new URL(url);
          expect(["api.deepgram.com", "api.eu.deepgram.com"]).toContain(parsed.hostname);
          expect(parsed.searchParams.get("mip_opt_out")).toBe("true");
          expect(parsed.searchParams.get("diarize")).toBeNull();
          expect(parsed.searchParams.get("token")).toBeNull();
          expect(parsed.searchParams.get("api_key")).toBeNull();
          if (diarize) {
            expect(parsed.searchParams.get("diarize_model")).toBe("latest");
          }
        },
      ),
      { numRuns: 100 },
    );
  });

  it("propriedade: qualquer recoveryRate fora de [1.0, 1.2] é rejeitado", () => {
    fc.assert(
      fc.property(
        fc.oneof(
          fc.double({ max: 0.999_999, noNaN: true }),
          fc.double({ min: 1.200_001, noNaN: true }),
          fc.constant(Number.NaN),
          fc.constant(Number.POSITIVE_INFINITY),
          fc.constant(Number.NEGATIVE_INFINITY),
        ),
        (recoveryRate) => {
          expect(() =>
            buildDeepgramListenUrl({
              ...createDefaultDeepgramConfig(),
              recoveryRate,
            }),
          ).toThrow();
        },
      ),
      { numRuns: 100 },
    );
  });
});
