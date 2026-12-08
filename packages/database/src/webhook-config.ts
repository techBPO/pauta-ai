import { isIP } from "node:net";
import {
  readIntegrationConfig,
  readIntegrationKey,
  sealIntegrationConfig,
} from "./integration-crypto.ts";

export interface WebhookConfig {
  url: string;
  signingSecret: string;
}

export function parseWebhookUrl(value: string): URL | null {
  if (value.length > 2_048) return null;
  try {
    const url = new URL(value);
    const hostname = url.hostname.replace(/\.$/, "");
    const validDomain =
      hostname.includes(".") &&
      hostname.length <= 253 &&
      hostname.split(".").every((label) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/.test(label));
    if (
      url.protocol !== "https:" ||
      url.port ||
      url.username ||
      url.password ||
      url.search ||
      url.hash ||
      !validDomain ||
      isIP(hostname) ||
      /\.(?:local|localhost|internal|onion)$/.test(hostname)
    )
      return null;
    url.hostname = hostname;
    return url.href.length <= 2_048 ? url : null;
  } catch {
    return null;
  }
}

export function readWebhookKey(value: string | undefined): Buffer | undefined {
  return readIntegrationKey(value, "PAUTA_WEBHOOK_KEY");
}

export function sealWebhookConfig(key: Buffer, ruleId: string, config: WebhookConfig): string {
  return sealIntegrationConfig(key, ruleId, config);
}

export function readWebhookConfig(key: Buffer, ruleId: string, value: string): WebhookConfig {
  return readIntegrationConfig<WebhookConfig>(key, ruleId, value);
}
