import {
  readIntegrationConfig,
  readIntegrationKey,
  sealIntegrationConfig,
} from "./integration-crypto.ts";

export interface ClickupConfig {
  workspaceId: string;
  listId: string;
  accessToken: string;
}

export function isClickupNumericId(value: string): boolean {
  return /^[1-9]\d{0,15}$/.test(value) && Number.isSafeInteger(Number(value));
}

export function isClickupAccessToken(value: string): boolean {
  return /^[\x21-\x7E]{16,512}$/.test(value);
}

export function readClickupKey(value: string | undefined): Buffer | undefined {
  return readIntegrationKey(value, "PAUTA_CLICKUP_KEY");
}

export function sealClickupConfig(key: Buffer, ruleId: string, config: ClickupConfig): string {
  return sealIntegrationConfig(key, `clickup:${ruleId}`, config);
}

export function readClickupConfig(key: Buffer, ruleId: string, value: string): ClickupConfig {
  return readIntegrationConfig<ClickupConfig>(key, `clickup:${ruleId}`, value);
}
