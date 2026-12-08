import { createCipheriv, createDecipheriv, randomBytes } from "node:crypto";
import { isIP } from "node:net";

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
  if (!value) return undefined;
  const key = Buffer.from(value, "base64url");
  if (key.length !== 32 || key.toString("base64url") !== value) {
    throw new Error("PAUTA_WEBHOOK_KEY deve conter 32 bytes codificados em base64url.");
  }
  return key;
}

export function sealWebhookConfig(key: Buffer, ruleId: string, config: WebhookConfig): string {
  const nonce = randomBytes(12);
  const cipher = createCipheriv("aes-256-gcm", key, nonce);
  cipher.setAAD(Buffer.from(ruleId));
  const ciphertext = Buffer.concat([cipher.update(JSON.stringify(config), "utf8"), cipher.final()]);
  return Buffer.concat([nonce, cipher.getAuthTag(), ciphertext]).toString("base64url");
}

export function readWebhookConfig(key: Buffer, ruleId: string, value: string): WebhookConfig {
  const bytes = Buffer.from(value, "base64url");
  const decipher = createDecipheriv("aes-256-gcm", key, bytes.subarray(0, 12));
  decipher.setAAD(Buffer.from(ruleId));
  decipher.setAuthTag(bytes.subarray(12, 28));
  return JSON.parse(
    Buffer.concat([decipher.update(bytes.subarray(28)), decipher.final()]).toString("utf8"),
  ) as WebhookConfig;
}
