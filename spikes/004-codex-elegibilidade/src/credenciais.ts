// Credenciais do spike ficam fora do repositório, em %LOCALAPPDATA%\pauta-spike (ou ~/.config/pauta-spike).
// Nunca são impressas, logadas ou copiadas para out/.
import { existsSync, mkdirSync, readFileSync, renameSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { randomUUID } from "node:crypto";

export const DIRETORIO =
  process.env.PAUTA_SPIKE_DIR ??
  (process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, "pauta-spike") : join(homedir(), ".config", "pauta-spike"));

const ARQUIVO_HOST = join(DIRETORIO, "host-id.txt");
const ARQUIVO_CREDENCIAIS = join(DIRETORIO, "credenciais.json");

export type Credenciais = {
  email: string | null;
  issuer: string;
  subject: string;
  client_id: string;
  ext_agent_host_id: string;
  id_token: string;
  access_token: string;
  refresh_token: string | null;
  token_type: string;
  expires_in: number;
  scopes: string[];
  saved_at: string;
};

function gravarAtomico(caminho: string, conteudo: string): void {
  mkdirSync(DIRETORIO, { recursive: true, mode: 0o700 });
  const tmp = `${caminho}.${process.pid}.tmp`;
  writeFileSync(tmp, conteudo, { mode: 0o600 });
  renameSync(tmp, caminho);
}

/** `ext_agent_host_id` estável por host: criado uma vez, antes do primeiro login, e reutilizado. */
export function obterHostId(): string {
  if (existsSync(ARQUIVO_HOST)) return readFileSync(ARQUIVO_HOST, "utf8").trim();
  const id = `urn:uuid:${randomUUID()}`;
  gravarAtomico(ARQUIVO_HOST, id);
  return id;
}

export function salvarCredenciais(c: Credenciais): void {
  gravarAtomico(ARQUIVO_CREDENCIAIS, JSON.stringify(c, null, 2));
}

export function lerCredenciais(): Credenciais | null {
  if (!existsSync(ARQUIVO_CREDENCIAIS)) return null;
  return JSON.parse(readFileSync(ARQUIVO_CREDENCIAIS, "utf8"));
}

export function expirado(c: Credenciais, margemSegundos = 120): boolean {
  const fim = Date.parse(c.saved_at) + c.expires_in * 1000;
  return Date.now() + margemSegundos * 1000 >= fim;
}
