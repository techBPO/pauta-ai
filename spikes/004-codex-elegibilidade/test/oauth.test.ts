import { test } from "node:test";
import assert from "node:assert/strict";
import {
  desafioPkce,
  construirUrlAutorizacao,
  interpretarCallback,
  validarClaimsIdToken,
  escopoPlanoConcedido,
  ESCOPOS,
} from "../src/oauth.ts";

test("PKCE S256: vetor do RFC 7636, apêndice B", () => {
  assert.equal(
    desafioPkce("dBjftJeZ4CVP-mB92K27uhbUJU1p1r_wW1gFWFOEjXk"),
    "E9Melhoa2OwvFrEMTJguCHaoeK1t8URWbuGJSstw-cM",
  );
});

test("URL de autorização do primeiro registro segue a doc do fluxo OSS", () => {
  const url = new URL(
    construirUrlAutorizacao({
      redirectUri: "http://127.0.0.1:1455/auth/callback",
      hostId: "urn:uuid:00000000-0000-4000-8000-000000000000",
      state: "st",
      nonce: "nn",
      codeChallenge: "cc",
    }),
  );
  assert.equal(url.origin + url.pathname, "https://auth.openai.com/api/accounts/authorize");
  const p = url.searchParams;
  assert.equal(p.get("client_id"), "dynamic_agent_client");
  assert.equal(p.get("agent_name_hint"), "Pauta (spike)");
  assert.equal(p.get("ext_agent_host_id"), "urn:uuid:00000000-0000-4000-8000-000000000000");
  assert.equal(p.get("response_type"), "code");
  assert.equal(p.get("redirect_uri"), "http://127.0.0.1:1455/auth/callback");
  assert.equal(p.get("scope"), "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
  assert.equal(p.get("resource"), "https://api.openai.com/v1");
  assert.equal(p.get("state"), "st");
  assert.equal(p.get("nonce"), "nn");
  assert.equal(p.get("code_challenge_method"), "S256");
  assert.equal(p.get("code_challenge"), "cc");
  assert.equal(ESCOPOS, "openid profile email offline_access resource.invoke chatgpt.tokens.use.direct");
});

test("callback: state diferente é recusado antes de qualquer outra coisa", () => {
  const r = interpretarCallback(new URLSearchParams("code=abc&state=outro&client_id=oaiapp_x"), "st");
  assert.equal(r.tipo, "state_invalido");
});

test("callback: erro OAuth é devolvido com código e descrição exatos", () => {
  const r = interpretarCallback(
    new URLSearchParams("error=access_denied&error_description=User%20declined&state=st"),
    "st",
  );
  assert.deepEqual(r, { tipo: "erro", erro: "access_denied", descricao: "User declined" });
});

test("callback: novo registro sem client_id emitido é registro incompleto", () => {
  const r = interpretarCallback(new URLSearchParams("code=abc&state=st"), "st");
  assert.equal(r.tipo, "registro_incompleto");
});

test("callback: dynamic_agent_client nunca é aceito como client_id emitido", () => {
  const r = interpretarCallback(new URLSearchParams("code=abc&state=st&client_id=dynamic_agent_client"), "st");
  assert.equal(r.tipo, "registro_incompleto");
});

test("callback: sucesso devolve code e client_id emitido", () => {
  const r = interpretarCallback(new URLSearchParams("code=abc&state=st&client_id=oaiapp_123"), "st");
  assert.deepEqual(r, { tipo: "codigo", code: "abc", clientId: "oaiapp_123" });
});

test("ID token: claims válidas não geram problemas", () => {
  const agora = 1_800_000_000;
  const claims = { iss: "https://auth.openai.com", aud: "oaiapp_123", exp: agora + 60, nonce: "nn", sub: "s" };
  assert.deepEqual(validarClaimsIdToken(claims, { clientId: "oaiapp_123", nonce: "nn", agora }), []);
});

test("ID token: emissor, audiência, expiração e nonce errados são todos apontados", () => {
  const agora = 1_800_000_000;
  const claims = { iss: "https://evil.example", aud: ["outro"], exp: agora - 1, nonce: "x", sub: "s" };
  const p = validarClaimsIdToken(claims, { clientId: "oaiapp_123", nonce: "nn", agora });
  assert.deepEqual(p.sort(), ["aud", "exp", "iss", "nonce"]);
});

test("escopo do plano: só conta se chatgpt.tokens.use.direct vier no scope concedido", () => {
  assert.equal(escopoPlanoConcedido("openid email chatgpt.tokens.use.direct"), true);
  assert.equal(escopoPlanoConcedido("openid email profile"), false);
  assert.equal(escopoPlanoConcedido(undefined), false);
});
