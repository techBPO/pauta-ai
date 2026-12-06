// `npm run login`: primeiro registro pelo fluxo oficial "Sign in with ChatGPT" para apps open source.
// Abre o navegador do sistema, espera o callback em loopback (até 15 min) e guarda as credenciais
// fora do repositório. No console e em out/ só aparecem o resultado e os escopos, nunca tokens ou e-mail.
import { createServer, type Server } from "node:http";
import { spawn } from "node:child_process";
import { mkdirSync, writeFileSync } from "node:fs";
import {
  aleatorioBase64Url,
  construirUrlAutorizacao,
  desafioPkce,
  ErroToken,
  escopoPlanoConcedido,
  interpretarCallback,
  trocarCodigo,
  validarClaimsIdToken,
  verificarAssinaturaIdToken,
  ESCOPO_PLANO,
  EMISSOR,
  type ResultadoCallback,
} from "./oauth.ts";
import { obterHostId, salvarCredenciais } from "./credenciais.ts";

const ESPERA_MS = 15 * 60 * 1000;
const PASTA_SAIDA = new URL("../out/", import.meta.url);

function registrar(resultado: Record<string, unknown>): void {
  mkdirSync(PASTA_SAIDA, { recursive: true });
  writeFileSync(
    new URL("login-resultado.json", PASTA_SAIDA),
    JSON.stringify({ quando: new Date().toISOString(), ...resultado }, null, 2),
  );
}

function semEmail(texto: string): string {
  return texto.replace(/[^\s"'<>]+@[^\s"'<>]+/g, "<email-removido>");
}

function escutar(servidor: Server, porta: number): Promise<number> {
  return new Promise((resolve, reject) => {
    servidor.once("error", reject);
    servidor.listen(porta, "127.0.0.1", () => {
      servidor.off("error", reject);
      const endereco = servidor.address();
      resolve(typeof endereco === "object" && endereco ? endereco.port : porta);
    });
  });
}

function abrirNavegador(url: string): void {
  if (process.platform === "win32") {
    // `start` via cmd quebra a URL nos `&`; o manipulador de protocolo do Windows abre o navegador padrão
    // com a URL intacta, sem passar por shell.
    spawn("rundll32", ["url.dll,FileProtocolHandler", url], { detached: true, stdio: "ignore" }).unref();
  } else {
    spawn(process.platform === "darwin" ? "open" : "xdg-open", [url], { detached: true, stdio: "ignore" }).unref();
  }
}

async function main(): Promise<void> {
  const hostId = obterHostId();
  const state = aleatorioBase64Url();
  const nonce = aleatorioBase64Url();
  const verificador = aleatorioBase64Url(48);

  let entregar!: (r: ResultadoCallback) => void;
  const callback = new Promise<ResultadoCallback>((r) => (entregar = r));

  const servidor = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://127.0.0.1");
    if (url.pathname !== "/auth/callback") {
      res.writeHead(404).end();
      return;
    }
    const r = interpretarCallback(url.searchParams, state);
    res.writeHead(200, { "content-type": "text/html; charset=utf-8" });
    res.end(
      r.tipo === "codigo"
        ? "<p>Pauta (spike): autorização recebida. Pode fechar esta aba.</p>"
        : "<p>Pauta (spike): a autorização não foi concluída. Veja o terminal.</p>",
    );
    entregar(r);
  });

  let porta: number;
  try {
    porta = await escutar(servidor, 1455);
  } catch {
    porta = await escutar(servidor, 0);
  }
  const redirectUri = `http://127.0.0.1:${porta}/auth/callback`;

  abrirNavegador(
    construirUrlAutorizacao({ redirectUri, hostId, state, nonce, codeChallenge: desafioPkce(verificador) }),
  );
  console.log("Navegador aberto; aguardando consentimento");

  const tempo = setTimeout(() => entregar({ tipo: "erro", erro: "tempo_esgotado", descricao: "15 minutos sem callback" }), ESPERA_MS);
  const r = await callback;
  clearTimeout(tempo);
  servidor.close();

  if (r.tipo !== "codigo") {
    registrar({ resultado: "recusado", etapa: "callback", ...r });
    console.log(`Login não concluído (${r.tipo}${"erro" in r ? `: ${r.erro}${r.descricao ? ` - ${r.descricao}` : ""}` : ""}).`);
    process.exitCode = 1;
    return;
  }

  let token;
  try {
    token = await trocarCodigo({ clientId: r.clientId, code: r.code, codeVerifier: verificador, redirectUri });
  } catch (e) {
    if (e instanceof ErroToken) {
      const corpo = semEmail(e.corpo).slice(0, 2000);
      registrar({ resultado: "recusado", etapa: "troca_do_codigo", status: e.status, corpo });
      console.log(`Troca do código recusada: HTTP ${e.status} ${corpo}`);
      process.exitCode = 1;
      return;
    }
    throw e;
  }

  if (!token.id_token) {
    registrar({ resultado: "incompleto", etapa: "id_token", detalhe: "resposta sem id_token" });
    console.log("A resposta do token veio sem id_token.");
    process.exitCode = 1;
    return;
  }
  const claims = await verificarAssinaturaIdToken(token.id_token);
  const problemas = validarClaimsIdToken(claims, { clientId: r.clientId, nonce, agora: Math.floor(Date.now() / 1000) });
  if (problemas.length > 0) {
    registrar({ resultado: "recusado", etapa: "validacao_id_token", problemas });
    console.log(`ID token inválido: ${problemas.join(", ")}`);
    process.exitCode = 1;
    return;
  }

  const escopos = (token.scope ?? "").split(/\s+/).filter(Boolean).sort();
  const plano = escopoPlanoConcedido(token.scope);
  salvarCredenciais({
    email: typeof claims.email === "string" ? claims.email : null,
    issuer: EMISSOR,
    subject: String(claims.sub),
    client_id: r.clientId,
    ext_agent_host_id: hostId,
    id_token: token.id_token,
    access_token: token.access_token,
    refresh_token: token.refresh_token ?? null,
    token_type: token.token_type,
    expires_in: token.expires_in,
    scopes: escopos,
    saved_at: new Date().toISOString(),
  });
  registrar({
    resultado: "aceito",
    idTokenAssinaturaEClaimsValidas: true,
    escopos,
    escopoPlanoConcedido: plano,
    recebeuRefreshToken: Boolean(token.refresh_token),
    expiresIn: token.expires_in,
  });
  console.log(`Login aceito. Escopo ${ESCOPO_PLANO} concedido: ${plano ? "sim" : "não"}.`);
  if (!plano) process.exitCode = 2;
}

main().catch((e) => {
  console.error(`Falha no login: ${semEmail((e as Error).message)}`);
  process.exitCode = 1;
});
