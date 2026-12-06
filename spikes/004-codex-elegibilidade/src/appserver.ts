// Cliente mínimo do Codex App Server por stdio: JSON em linhas, no estilo JSON-RPC sem o campo "jsonrpc".
import { spawn, type ChildProcessWithoutNullStreams } from "node:child_process";
import { createInterface } from "node:readline";

type Mensagem = {
  id?: number | string;
  method?: string;
  params?: any;
  result?: any;
  error?: { code: number; message: string; data?: unknown };
};

export type TratadorDePedido = (metodo: string, params: any) => { result?: unknown; error?: { code: number; message: string } };

export class ClienteAppServer {
  private processo: ChildProcessWithoutNullStreams;
  private proximoId = 1;
  private pendentes = new Map<number, { resolve: (v: any) => void; reject: (e: Error) => void }>();
  private ouvintes: Array<(metodo: string, params: any) => void> = [];
  private stderr: string[] = [];
  readonly encerrado: Promise<number | null>;

  constructor(comando: string, args: string[], opcoes: { env: NodeJS.ProcessEnv; cwd: string }, tratarPedido: TratadorDePedido) {
    this.processo = spawn(comando, args, { env: opcoes.env, cwd: opcoes.cwd, stdio: ["pipe", "pipe", "pipe"], windowsHide: true });
    this.encerrado = new Promise((resolve) => this.processo.on("exit", (codigo) => resolve(codigo)));
    this.processo.on("exit", () => {
      for (const p of this.pendentes.values()) p.reject(new Error("app-server encerrou antes de responder"));
      this.pendentes.clear();
    });

    // stderr fica só em memória (últimas linhas) para diagnóstico de falha; não vai para log.
    createInterface({ input: this.processo.stderr }).on("line", (l) => {
      this.stderr.push(l);
      if (this.stderr.length > 40) this.stderr.shift();
    });

    createInterface({ input: this.processo.stdout }).on("line", (linha) => {
      if (!linha.trim()) return;
      let m: Mensagem;
      try {
        m = JSON.parse(linha);
      } catch {
        return;
      }
      if (m.method !== undefined && m.id !== undefined) {
        const resposta = tratarPedido(m.method, m.params);
        this.enviar({ id: m.id, ...resposta });
      } else if (m.method !== undefined) {
        for (const o of this.ouvintes) o(m.method, m.params);
      } else if (typeof m.id === "number" && this.pendentes.has(m.id)) {
        const p = this.pendentes.get(m.id)!;
        this.pendentes.delete(m.id);
        if (m.error) p.reject(Object.assign(new Error(m.error.message), { rpc: m.error }));
        else p.resolve(m.result);
      }
    });
  }

  private enviar(m: Mensagem): void {
    this.processo.stdin.write(`${JSON.stringify(m)}\n`);
  }

  pedir<T = any>(method: string, params: unknown): Promise<T> {
    const id = this.proximoId++;
    return new Promise<T>((resolve, reject) => {
      this.pendentes.set(id, { resolve, reject });
      this.enviar({ id, method, params });
    });
  }

  notificar(method: string, params?: unknown): void {
    this.enviar(params === undefined ? { method } : { method, params });
  }

  aoNotificar(o: (metodo: string, params: any) => void): void {
    this.ouvintes.push(o);
  }

  ultimasLinhasDeErro(): string[] {
    return [...this.stderr];
  }

  async fechar(): Promise<void> {
    this.processo.stdin.end();
    const t = setTimeout(() => this.processo.kill(), 3000);
    await this.encerrado;
    clearTimeout(t);
  }
}
