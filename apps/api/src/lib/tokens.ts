import { createHash, createHmac, randomBytes, randomUUID, timingSafeEqual } from "node:crypto";

const JWT_ISSUER = "pauta-api";
const JWT_AUDIENCE = "pauta-clients";
const JWT_HEADER_B64 = Buffer.from(JSON.stringify({ alg: "HS256", typ: "JWT" }), "utf8").toString(
  "base64url",
);

export interface AccessTokenClaims {
  iss: string;
  aud: string;
  sub: string;
  sid: string;
  jti: string;
  iat: number;
  exp: number;
}

export function signAccessToken(
  params: {
    userId: string;
    sessionId: string;
    ttlSec: number;
    nowSec?: number;
  },
  secret: string,
): { token: string; expiresAt: string } {
  const iat = Math.floor(params.nowSec ?? Date.now() / 1000);
  const exp = iat + params.ttlSec;
  const payload: AccessTokenClaims = {
    iss: JWT_ISSUER,
    aud: JWT_AUDIENCE,
    sub: params.userId,
    sid: params.sessionId,
    jti: randomUUID(),
    iat,
    exp,
  };
  const payloadB64 = Buffer.from(JSON.stringify(payload), "utf8").toString("base64url");
  const signingInput = `${JWT_HEADER_B64}.${payloadB64}`;
  const sigB64 = createHmac("sha256", secret).update(signingInput, "utf8").digest("base64url");

  return {
    token: `${signingInput}.${sigB64}`,
    expiresAt: new Date(exp * 1000).toISOString(),
  };
}

export function verifyAccessToken(
  token: string,
  secret: string,
  nowSec: number = Math.floor(Date.now() / 1000),
): AccessTokenClaims | null {
  const parts = token.split(".");
  if (parts.length !== 3) return null;
  const [headerB64, payloadB64, sigB64] = parts;
  if (!headerB64 || !payloadB64 || !sigB64) return null;

  let header: unknown;
  try {
    header = JSON.parse(Buffer.from(headerB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }
  if (
    typeof header !== "object" ||
    header === null ||
    (header as { alg?: unknown }).alg !== "HS256" ||
    (header as { typ?: unknown }).typ !== "JWT"
  ) {
    return null;
  }

  const signingInput = `${headerB64}.${payloadB64}`;
  const expectedSig = createHmac("sha256", secret).update(signingInput, "utf8").digest();
  let providedSig: Buffer;
  try {
    providedSig = Buffer.from(sigB64, "base64url");
  } catch {
    return null;
  }
  if (providedSig.length !== expectedSig.length || !timingSafeEqual(providedSig, expectedSig)) {
    return null;
  }

  let payload: unknown;
  try {
    payload = JSON.parse(Buffer.from(payloadB64, "base64url").toString("utf8"));
  } catch {
    return null;
  }

  if (typeof payload !== "object" || payload === null) return null;
  const claims = payload as Partial<AccessTokenClaims>;
  if (
    claims.iss !== JWT_ISSUER ||
    claims.aud !== JWT_AUDIENCE ||
    typeof claims.sub !== "string" ||
    !claims.sub ||
    typeof claims.sid !== "string" ||
    !claims.sid ||
    typeof claims.jti !== "string" ||
    !claims.jti ||
    typeof claims.iat !== "number" ||
    typeof claims.exp !== "number"
  ) {
    return null;
  }

  if (nowSec >= claims.exp) {
    return null;
  }

  return claims as AccessTokenClaims;
}

export function generateRefreshToken(): string {
  return randomBytes(32).toString("base64url");
}

export function hashRefreshToken(token: string): string {
  return createHash("sha256").update(token, "utf8").digest("hex");
}
