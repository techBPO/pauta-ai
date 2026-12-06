// Fluxo oficial "Sign in with ChatGPT" para apps open source (registro dinâmico).
// Fonte: https://developers.openai.com/siwc/token-sharing-open-source/sign-in (consulta em 2026-12-05).
import { createHash, createPublicKey, randomBytes, verify } from "node:crypto";

export const AUTORIZACAO = "https://auth.openai.com/api/accounts/authorize";
export const TOKEN = "https://auth.openai.com/api/accounts/oauth/token";
export const DESCOBERTA = "https://auth.openai.com/.well-known/openid-configuration";
export const EMISSOR = "https://auth.openai.com";
export const RECURSO = "https://api.openai.com/v1";
export const CLIENTE_DINAMICO = "dynamic_agent_client";
export const NOME_DO_AGENTE = "Pauta (spike)";
export const ESCOPO_PLANO = "chatgpt.tokens.use.direct";
export const ESCOPOS = `openid profile email offline_access resource.invoke ${ESCOPO_PLANO}`;

export function aleatorioBase64Url(bytes = 32): string {
  return randomBytes(bytes).toString("base64url");
}

export function desafioPkce(verificador: string): string {
  return createHash("sha256").update(verificador, "ascii").digest("base64url");
}

export function construirUrlAutorizacao(p: {
  redirectUri: string;
  hostId: string;
  state: string;
  nonce: string;
  codeChallenge: string;
}): string {
  const url = new URL(AUTORIZACAO);
  const q = url.searchParams;
  q.set("client_id", CLIENTE_DINAMICO);
  q.set("agent_name_hint", NOME_DO_AGENTE);
  q.set("ext_agent_host_id", p.hostId);
  q.set("response_type", "code");
  q.set("redirect_uri", p.redirectUri);
  q.set("scope", ESCOPOS);
  q.set("resource", RECURSO);
  q.set("state", p.state);
  q.set("nonce", p.nonce);
  q.set("code_challenge_method", "S256");
  q.set("code_challenge", p.codeChallenge);
  return url.toString();
}

export type ResultadoCallback =
  | { tipo: "state_invalido" }
  | { tipo: "erro"; erro: string; descricao: string | null }
  | { tipo: "registro_incompleto" }
  | { tipo: "codigo"; code: string; clientId: string };

/** Primeiro registro: o callback precisa trazer o client_id emitido (oaiapp_...). */
export function interpretarCallback(q: URLSearchParams, stateEsperado: string): ResultadoCallback {
  if (q.get("state") !== stateEsperado) return { tipo: "state_invalido" };
  const erro = q.get("error");
  if (erro) return { tipo: "erro", erro, descricao: q.get("error_description") };
  const code = q.get("code");
  const clientId = q.get("client_id");
  if (!code || !clientId || clientId === CLIENTE_DINAMICO) return { tipo: "registro_incompleto" };
  return { tipo: "codigo", code, clientId };
}

export function validarClaimsIdToken(
  claims: Record<string, unknown>,
  o: { clientId: string; nonce: string; agora: number },
): string[] {
  const problemas: string[] = [];
  if (claims.iss !== EMISSOR) problemas.push("iss");
  const aud = Array.isArray(claims.aud) ? claims.aud : [claims.aud];
  if (!aud.includes(o.clientId)) problemas.push("aud");
  if (typeof claims.exp !== "number" || claims.exp <= o.agora) problemas.push("exp");
  if (claims.nonce !== o.nonce) problemas.push("nonce");
  return problemas;
}

export function escopoPlanoConcedido(scope: string | undefined): boolean {
  return (scope ?? "").split(/\s+/).includes(ESCOPO_PLANO);
}

/** Verifica a assinatura do ID token (RS256) contra o JWKS publicado e devolve as claims. */
export async function verificarAssinaturaIdToken(idToken: string): Promise<Record<string, unknown>> {
  const [h, p, s] = idToken.split(".");
  if (!h || !p || !s) throw new Error("ID token malformado");
  const cabecalho = JSON.parse(Buffer.from(h, "base64url").toString("utf8"));
  if (cabecalho.alg !== "RS256") throw new Error(`algoritmo inesperado no ID token: ${cabecalho.alg}`);
  const descoberta = await (await fetch(DESCOBERTA)).json();
  const jwks = await (await fetch(descoberta.jwks_uri)).json();
  const jwk = jwks.keys.find((k: { kid?: string }) => k.kid === cabecalho.kid);
  if (!jwk) throw new Error("chave do ID token não encontrada no JWKS");
  const chave = createPublicKey({ key: jwk, format: "jwk" });
  const ok = verify("RSA-SHA256", Buffer.from(`${h}.${p}`), chave, Buffer.from(s, "base64url"));
  if (!ok) throw new Error("assinatura do ID token inválida");
  return JSON.parse(Buffer.from(p, "base64url").toString("utf8"));
}

export type RespostaToken = {
  access_token: string;
  refresh_token?: string;
  id_token?: string;
  token_type: string;
  expires_in: number;
  scope?: string;
};

/** Erro do endpoint de token, preservando status e corpo (que nunca contém token em caso de falha). */
export class ErroToken extends Error {
  status: number;
  corpo: string;
  constructor(status: number, corpo: string) {
    super(`endpoint de token respondeu ${status}`);
    this.status = status;
    this.corpo = corpo;
  }
}

async function postarToken(campos: Record<string, string>): Promise<RespostaToken> {
  const r = await fetch(TOKEN, {
    method: "POST",
    headers: { "content-type": "application/x-www-form-urlencoded", accept: "application/json" },
    body: new URLSearchParams(campos).toString(),
  });
  const corpo = await r.text();
  if (r.status !== 200) throw new ErroToken(r.status, corpo);
  return JSON.parse(corpo);
}

export function trocarCodigo(p: {
  clientId: string;
  code: string;
  codeVerifier: string;
  redirectUri: string;
}): Promise<RespostaToken> {
  return postarToken({
    grant_type: "authorization_code",
    client_id: p.clientId,
    code: p.code,
    code_verifier: p.codeVerifier,
    redirect_uri: p.redirectUri,
    resource: RECURSO,
  });
}

export function renovar(p: { clientId: string; refreshToken: string }): Promise<RespostaToken> {
  return postarToken({
    grant_type: "refresh_token",
    client_id: p.clientId,
    refresh_token: p.refreshToken,
    resource: RECURSO,
  });
}
