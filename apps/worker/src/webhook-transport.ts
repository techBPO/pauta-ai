import { Resolver } from "node:dns/promises";
import { request } from "node:https";
import { BlockList, isIP } from "node:net";
import { checkServerIdentity } from "node:tls";
import { parseWebhookUrl } from "@pauta/database";

const ipv4Blocked = new BlockList();
for (const [base, prefix] of [
  ["0.0.0.0", 8],
  ["10.0.0.0", 8],
  ["100.64.0.0", 10],
  ["127.0.0.0", 8],
  ["169.254.0.0", 16],
  ["172.16.0.0", 12],
  ["192.0.0.0", 24],
  ["192.0.2.0", 24],
  ["192.88.99.0", 24],
  ["192.168.0.0", 16],
  ["198.18.0.0", 15],
  ["198.51.100.0", 24],
  ["203.0.113.0", 24],
  ["224.0.0.0", 3],
] as const) {
  ipv4Blocked.addSubnet(base, prefix);
}
const ipv6Global = new BlockList();
ipv6Global.addSubnet("2000::", 3, "ipv6");
const ipv6Blocked = new BlockList();
for (const [base, prefix] of [
  ["2001::", 23],
  ["2001:db8::", 32],
  ["2002::", 16],
  ["3fff::", 20],
] as const) {
  ipv6Blocked.addSubnet(base, prefix, "ipv6");
}

function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) return !ipv4Blocked.check(address);
  return family === 6 && ipv6Global.check(address, "ipv6") && !ipv6Blocked.check(address, "ipv6");
}

async function resolveAddresses(host: string): Promise<string[]> {
  const resolver = new Resolver({ timeout: 1_500, tries: 1 });
  const timer = setTimeout(() => resolver.cancel(), 2_000);
  try {
    const answers = await Promise.allSettled([resolver.resolve4(host), resolver.resolve6(host)]);
    return answers.flatMap((answer) => {
      if (answer.status === "fulfilled") return answer.value;
      const { code } = answer.reason as { code?: string };
      if (code === "ENODATA" || code === "ENOTFOUND") return [];
      throw new Error("webhook_dns_unavailable");
    });
  } finally {
    clearTimeout(timer);
  }
}

export type PreparedWebhook =
  | { kind: "blocked"; reason: "destination_blocked" | "destination_unresolved" }
  | { kind: "retry"; reason: "dns_unavailable" }
  | { kind: "ready"; send(body: string, headers: Record<string, string>): Promise<number> };

export async function prepareWebhook(
  rawUrl: string,
  resolve: (host: string) => Promise<string[]> = resolveAddresses,
): Promise<PreparedWebhook> {
  const target = parseWebhookUrl(rawUrl);
  if (!target) return { kind: "blocked", reason: "destination_blocked" };
  let addresses: string[];
  try {
    addresses = await resolve(target.hostname);
  } catch {
    return { kind: "retry", reason: "dns_unavailable" };
  }
  const [address] = addresses;
  if (!address) return { kind: "blocked", reason: "destination_unresolved" };
  if (!addresses.every(isPublicAddress)) return { kind: "blocked", reason: "destination_blocked" };

  return {
    kind: "ready",
    send(body, headers) {
      return new Promise((resolveStatus, reject) => {
        // Conecta ao IP validado e preserva o hostname original para TLS e HTTP.
        const req = request(
          {
            hostname: address,
            servername: target.hostname,
            checkServerIdentity: (_name, certificate) =>
              checkServerIdentity(target.hostname, certificate),
            port: 443,
            path: target.pathname,
            method: "POST",
            agent: false,
            signal: AbortSignal.timeout(4_000),
            headers: {
              ...headers,
              host: target.host,
              "content-type": "application/json",
              "content-length": Buffer.byteLength(body).toString(),
            },
          },
          (response) => {
            resolveStatus(response.statusCode ?? 502);
            response.destroy();
          },
        );
        req.once("error", reject);
        req.end(body);
      });
    },
  };
}
