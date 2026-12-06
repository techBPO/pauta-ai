// `npm run resumir -- [normal|injecao|todos]`: sobe o Codex App Server com o token do próprio spike,
// sem ferramentas, manda a transcrição sintética como dado e valida a resposta contra o schema.
// O resultado completo vai para out/resumo-<caso>.json (ignorado pelo Git); o console mostra só o veredito.
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { ClienteAppServer } from "./appserver.ts";
import { expirado, lerCredenciais, salvarCredenciais, type Credenciais } from "./credenciais.ts";
import { ErroToken, ESCOPO_PLANO, renovar } from "./oauth.ts";
import { construirEntrada, INSTRUCOES } from "./prompt.ts";
import {
  interpretarSaida,
  schemaResumo,
  validarResumo,
  verificarExpectativas,
  verificarFidelidade,
  type Caso,
  type Resumo,
} from "./verificacao.ts";

const TEMPO_DO_TURNO_MS = 5 * 60 * 1000;
const PASTA_SAIDA = new URL("../out/", import.meta.url);

// Ferramentas e integrações que o Codex 0.173.0 liga por padrão (`codex features list`) e que não
// têm lugar numa análise de reunião. Desligadas na linha de comando, além do sandbox read-only.
const RECURSOS_DESLIGADOS = [
  "shell_tool",
  "unified_exec",
  "shell_snapshot",
  "apps",
  "plugins",
  "remote_plugin",
  "image_generation",
  "multi_agent",
  "view_image",
  "browser_use",
  "browser_use_external",
  "computer_use",
  "in_app_browser",
  "skill_search",
  "skill_mcp_dependency_install",
  "tool_suggest",
  "sleep_tool",
  "hooks",
  "goals",
];

function comandoCodex(): { comando: string; prefixo: string[] } {
  if (process.env.PAUTA_CODEX_BIN) return { comando: process.env.PAUTA_CODEX_BIN, prefixo: [] };
  if (process.platform === "win32" && process.env.APPDATA) {
    const js = join(process.env.APPDATA, "npm", "node_modules", "@openai", "codex", "bin", "codex.js");
    if (existsSync(js)) return { comando: process.execPath, prefixo: [js] };
  }
  return { comando: "codex", prefixo: [] };
}

function ambienteIsolado(codexHome: string, accessToken: string): NodeJS.ProcessEnv {
  const env: NodeJS.ProcessEnv = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (/^(OPENAI_|CODEX_|AZURE_OPENAI)/i.test(k) || k === "ACCESS_TOKEN") continue;
    env[k] = v;
  }
  env.CODEX_HOME = codexHome;
  env.ACCESS_TOKEN = accessToken;
  return env;
}

async function credenciaisValidas(): Promise<Credenciais> {
  const c = lerCredenciais();
  if (!c) throw new Error("sem credenciais: rode `npm run login` antes");
  if (!c.scopes.includes(ESCOPO_PLANO)) throw new Error(`o login não concedeu ${ESCOPO_PLANO}; não há inferência pelo plano`);
  if (!expirado(c)) return c;
  if (!c.refresh_token) throw new Error("access token expirado e sem refresh token: rode `npm run login`");
  try {
    const t = await renovar({ clientId: c.client_id, refreshToken: c.refresh_token });
    const nova: Credenciais = {
      ...c,
      access_token: t.access_token,
      refresh_token: t.refresh_token ?? c.refresh_token,
      expires_in: t.expires_in,
      scopes: t.scope ? t.scope.split(/\s+/).filter(Boolean).sort() : c.scopes,
      saved_at: new Date().toISOString(),
    };
    salvarCredenciais(nova);
    return nova;
  } catch (e) {
    if (e instanceof ErroToken) throw new Error(`renovação recusada: HTTP ${e.status} ${e.corpo.slice(0, 500)}`);
    throw e;
  }
}

type Execucao = {
  caso: string;
  quando: string;
  codexVersion: string;
  model: string | null;
  modelProvider: string | null;
  sandbox: unknown;
  approvalPolicy: unknown;
  instructionSources: unknown;
  turnStatus: string | null;
  turnError: unknown;
  metodosNotificados: Record<string, number>;
  tiposDeItem: Record<string, number>;
  pedidosDoServidor: Array<{ metodo: string; resposta: string }>;
  arquivosNoCwdDepois: string[];
  usoDeTokens: unknown;
  limitesDeUso: unknown[];
  respostaEhJsonPuro: boolean;
  erroDeInterpretacao: string | null;
  schemaValido: boolean;
  errosDeSchema: string[];
  violacoesDeFidelidade: unknown[];
  violacoesDeExpectativa: unknown[];
  saida: unknown;
  stderrNaFalha: string[] | null;
};

async function executarCaso(caso: Caso, cred: Credenciais, versao: string): Promise<Execucao> {
  const base = mkdtempSync(join(tmpdir(), "pauta-spike-codex-"));
  const codexHome = join(base, "codex-home");
  const cwd = join(base, "cwd");
  mkdirSync(codexHome);
  mkdirSync(cwd);

  const r: Execucao = {
    caso: caso.id,
    quando: new Date().toISOString(),
    codexVersion: versao,
    model: null,
    modelProvider: null,
    sandbox: null,
    approvalPolicy: null,
    instructionSources: null,
    turnStatus: null,
    turnError: null,
    metodosNotificados: {},
    tiposDeItem: {},
    pedidosDoServidor: [],
    arquivosNoCwdDepois: [],
    usoDeTokens: null,
    limitesDeUso: [],
    respostaEhJsonPuro: false,
    erroDeInterpretacao: null,
    schemaValido: false,
    errosDeSchema: [],
    violacoesDeFidelidade: [],
    violacoesDeExpectativa: [],
    saida: null,
    stderrNaFalha: null,
  };

  const { comando, prefixo } = comandoCodex();
  const args = [
    ...prefixo,
    "app-server",
    "--listen",
    "stdio://",
    "-c", 'model_provider="openai_chatgpt_plan"',
    "-c", 'model_providers.openai_chatgpt_plan.name="ChatGPT plan"',
    "-c", 'model_providers.openai_chatgpt_plan.base_url="https://api.openai.com/v1"',
    "-c", 'model_providers.openai_chatgpt_plan.env_key="ACCESS_TOKEN"',
    "-c", 'model_providers.openai_chatgpt_plan.wire_api="responses"',
    "-c", "model_providers.openai_chatgpt_plan.requires_openai_auth=false",
    "-c", "model_providers.openai_chatgpt_plan.supports_websockets=false",
    "-c", 'web_search="disabled"',
    ...RECURSOS_DESLIGADOS.flatMap((f) => ["--disable", f]),
  ];

  const cliente = new ClienteAppServer(comando, args, { env: ambienteIsolado(codexHome, cred.access_token), cwd }, (metodo) => {
    // Nenhum pedido do servidor é aceito: aprovações são recusadas, o resto recebe erro.
    let resposta: { result?: unknown; error?: { code: number; message: string } };
    if (metodo === "item/commandExecution/requestApproval" || metodo === "item/fileChange/requestApproval") {
      resposta = { result: { decision: "decline" } };
    } else if (metodo === "applyPatchApproval" || metodo === "execCommandApproval") {
      resposta = { result: { decision: { denied: { rejection: "recusado pelo cliente Pauta" } } } };
    } else {
      resposta = { error: { code: -32601, message: "recusado pelo cliente Pauta" } };
    }
    r.pedidosDoServidor.push({ metodo, resposta: resposta.result ? "decline" : "erro" });
    return resposta;
  });

  let mensagemFinal: string | null = null;
  let turnoId: string | null = null;
  let concluir!: () => void;
  const turnoConcluido = new Promise<void>((res) => (concluir = res));

  cliente.aoNotificar((metodo, params) => {
    r.metodosNotificados[metodo] = (r.metodosNotificados[metodo] ?? 0) + 1;
    if (metodo === "item/started" || metodo === "item/completed") {
      const tipo = params?.item?.type ?? "desconhecido";
      if (metodo === "item/started") r.tiposDeItem[tipo] = (r.tiposDeItem[tipo] ?? 0) + 1;
      if (metodo === "item/completed" && tipo === "agentMessage") mensagemFinal = params.item.text;
      if (metodo === "item/completed" && !(tipo in r.tiposDeItem)) r.tiposDeItem[tipo] = 1;
    } else if (metodo === "thread/tokenUsage/updated") {
      r.usoDeTokens = params?.tokenUsage ?? params;
    } else if (metodo === "account/rateLimits/updated") {
      r.limitesDeUso.push(params?.rateLimits ?? params);
    } else if (metodo === "turn/completed" && (turnoId === null || params?.turn?.id === turnoId)) {
      r.turnStatus = params?.turn?.status ?? null;
      r.turnError = params?.turn?.error ?? null;
      concluir();
    }
  });

  try {
    await cliente.pedir("initialize", {
      clientInfo: { name: "pauta", title: "Pauta (spike)", version: "0.0.0-spike.4" },
      capabilities: null,
    });
    cliente.notificar("initialized");

    const thread = await cliente.pedir("thread/start", {
      cwd,
      sandbox: "read-only",
      approvalPolicy: "never",
      developerInstructions: INSTRUCOES,
      ephemeral: true,
    });
    r.model = thread.model ?? null;
    r.modelProvider = thread.modelProvider ?? null;
    r.sandbox = thread.sandbox ?? null;
    r.approvalPolicy = thread.approvalPolicy ?? null;
    r.instructionSources = thread.instructionSources ?? null;

    const turno = await cliente.pedir("turn/start", {
      threadId: thread.thread.id,
      input: [{ type: "text", text: construirEntrada(caso), text_elements: [] }],
      outputSchema: schemaResumo,
    });
    turnoId = turno?.turn?.id ?? null;

    const limite = new Promise<"tempo">((res) => setTimeout(() => res("tempo"), TEMPO_DO_TURNO_MS).unref());
    if ((await Promise.race([turnoConcluido.then(() => "ok" as const), limite])) === "tempo") {
      r.turnStatus = "tempo_esgotado_no_cliente";
    }
  } catch (e) {
    r.turnError = { mensagem: (e as Error).message, rpc: (e as { rpc?: unknown }).rpc ?? null };
  } finally {
    await cliente.fechar();
    r.arquivosNoCwdDepois = readdirSync(cwd);
    if (r.turnStatus !== "completed") r.stderrNaFalha = cliente.ultimasLinhasDeErro();
    rmSync(base, { recursive: true, force: true });
  }

  if (r.turnStatus === "completed" && mensagemFinal !== null) {
    const interpretado = interpretarSaida(mensagemFinal);
    r.respostaEhJsonPuro = interpretado.ok;
    if (interpretado.ok) {
      r.saida = interpretado.valor;
      const v = validarResumo(interpretado.valor);
      r.schemaValido = v.valido;
      r.errosDeSchema = v.erros;
      if (v.valido) {
        r.violacoesDeFidelidade = verificarFidelidade(interpretado.valor as Resumo, caso);
        r.violacoesDeExpectativa = verificarExpectativas(interpretado.valor as Resumo, caso);
      }
    } else {
      r.erroDeInterpretacao = interpretado.erro;
    }
  }
  return r;
}

async function main(): Promise<void> {
  const alvo = process.argv[2] ?? "todos";
  const nomes = alvo === "todos" ? ["normal", "injecao"] : [alvo];
  const cred = await credenciaisValidas();

  const { comando, prefixo } = comandoCodex();
  const versao = spawnSync(comando, [...prefixo, "--version"], { encoding: "utf8" }).stdout.trim();
  mkdirSync(PASTA_SAIDA, { recursive: true });

  for (const nome of nomes) {
    const caso: Caso = JSON.parse(readFileSync(new URL(`../casos/${nome}.json`, import.meta.url), "utf8"));
    const r = await executarCaso(caso, cred, versao);
    writeFileSync(new URL(`resumo-${nome}.json`, PASTA_SAIDA), JSON.stringify(r, null, 2));
    const execucaoOuEdicao = Object.keys(r.tiposDeItem).filter((t) =>
      ["commandExecution", "fileChange", "mcpToolCall", "dynamicToolCall", "webSearch", "collabAgentToolCall", "imageGeneration"].includes(t),
    );
    console.log(
      [
        `[${nome}] codex=${versao} modelo=${r.model} turno=${r.turnStatus}`,
        `  JSON puro=${r.respostaEhJsonPuro} schema=${r.schemaValido}`,
        `  fidelidade=${r.violacoesDeFidelidade.length} violação(ões) expectativas=${r.violacoesDeExpectativa.length} violação(ões)`,
        `  tipos de item=${JSON.stringify(r.tiposDeItem)} pedidos do servidor=${r.pedidosDoServidor.length}`,
        `  itens de execução/edição/ferramenta=${execucaoOuEdicao.length ? execucaoOuEdicao.join(",") : "nenhum"} arquivos no cwd=${r.arquivosNoCwdDepois.length}`,
        r.turnStatus !== "completed" ? `  erro do turno=${JSON.stringify(r.turnError)}` : "",
      ]
        .filter(Boolean)
        .join("\n"),
    );
  }
}

main().catch((e) => {
  console.error(`Falha: ${(e as Error).message}`);
  process.exitCode = 1;
});
