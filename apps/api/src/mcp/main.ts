import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SEARCH_LIMIT_MAX, SEARCH_QUERY_MAX_CHARS } from "@pauta/shared";
import { z } from "zod";
import {
  actionItemPageOutput,
  decisionPageOutput,
  knowledgePageInput,
  knowledgePath,
  meetingInput,
  meetingOutput,
} from "../lib/meeting-knowledge.ts";

const searchInput = z.strictObject({
  query: z.string().trim().min(1).max(SEARCH_QUERY_MAX_CHARS),
  limit: z.number().int().min(1).max(SEARCH_LIMIT_MAX).optional(),
});

const searchOutput = z.object({
  items: z
    .array(
      z.object({
        meetingId: z.string(),
        meetingTitle: z.string(),
        meetingStartedAt: z.string(),
        segmentId: z.string(),
        startMs: z.number().int(),
        endMs: z.number().int(),
        text: z.string(),
        truncated: z.boolean(),
      }),
    )
    .max(SEARCH_LIMIT_MAX),
});

function apiOrigin(value: string | undefined) {
  const url = URL.parse(value?.trim() ?? "");
  const localHttp = url?.protocol === "http:" && ["127.0.0.1", "[::1]"].includes(url.hostname);
  if (
    !url ||
    (url.protocol !== "https:" && !localHttp) ||
    url.username ||
    url.password ||
    url.pathname !== "/" ||
    url.search ||
    url.hash
  ) {
    return null;
  }
  return url;
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

async function main() {
  const origin = apiOrigin(process.env.PAUTA_MCP_API_URL);
  const workspaceId = z.uuid().safeParse(process.env.PAUTA_MCP_WORKSPACE_ID?.trim());
  const accessToken = process.env.PAUTA_MCP_ACCESS_TOKEN?.trim();
  if (!origin || !workspaceId.success || !accessToken) {
    process.stderr.write(
      "Configure PAUTA_MCP_API_URL, PAUTA_MCP_WORKSPACE_ID e PAUTA_MCP_ACCESS_TOKEN.\n",
    );
    process.exitCode = 1;
    return;
  }

  async function request(
    url: URL,
    output: z.ZodType<Record<string, unknown>>,
    signal: AbortSignal,
    messages: { notFound: string; unavailable: string },
    body?: Record<string, unknown>,
  ) {
    try {
      const response = await fetch(url, {
        ...(body && {
          method: "POST",
          body: JSON.stringify(body),
        }),
        headers: {
          authorization: `Bearer ${accessToken}`,
          ...(body && { "content-type": "application/json" }),
        },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
      });

      if (!response.ok) {
        await response.body?.cancel();
        if (response.status === 401) return toolError("Sessão Pauta inválida ou expirada.");
        if (response.status === 403 || response.status === 404) return toolError(messages.notFound);
        if (response.status === 429) return toolError("Limite de consultas do Pauta atingido.");
        return toolError(messages.unavailable);
      }

      const data = output.parse(await response.json());
      return {
        structuredContent: data,
        content: [{ type: "text" as const, text: JSON.stringify(data) }],
      };
    } catch {
      return toolError(messages.unavailable);
    }
  }

  const readMeeting = (
    view: "meeting" | "decisions" | "action_items",
    { meetingId, cursor, limit }: z.infer<typeof knowledgePageInput>,
    output: z.ZodType<Record<string, unknown>>,
    signal: AbortSignal,
  ) => {
    const url = new URL(knowledgePath, origin);
    url.search = new URLSearchParams({
      workspaceId: workspaceId.data,
      meetingId,
      view,
      ...(cursor !== undefined && { cursor }),
      ...(limit !== undefined && { limit: String(limit) }),
    }).toString();
    return request(url, output, signal, {
      notFound: "Reunião Pauta indisponível.",
      unavailable: "Consulta de reunião indisponível no Pauta.",
    });
  };

  const server = new McpServer({ name: "pauta", version: "0.1.0" });
  const searchUrl = new URL("/v1/search", origin);
  server.registerTool(
    "search_meetings",
    {
      description: "Busca trechos finais de reuniões autorizadas no workspace configurado.",
      inputSchema: searchInput,
      outputSchema: searchOutput,
      annotations: { readOnlyHint: true },
    },
    (input, { signal }) =>
      request(
        searchUrl,
        searchOutput,
        signal,
        {
          notFound: "Workspace Pauta indisponível.",
          unavailable: "Busca indisponível no Pauta.",
        },
        { ...input, workspaceId: workspaceId.data },
      ),
  );
  server.registerTool(
    "get_meeting",
    {
      description: "Consulta os detalhes de uma reunião autorizada e o resumo mais recente.",
      inputSchema: meetingInput,
      outputSchema: meetingOutput,
      annotations: { readOnlyHint: true },
    },
    (input, { signal }) => readMeeting("meeting", input, meetingOutput, signal),
  );
  server.registerTool(
    "list_decisions",
    {
      description: "Lista decisões confirmadas da versão mais recente do resumo da reunião.",
      inputSchema: knowledgePageInput,
      outputSchema: decisionPageOutput,
      annotations: { readOnlyHint: true },
    },
    (input, { signal }) => readMeeting("decisions", input, decisionPageOutput, signal),
  );
  server.registerTool(
    "list_action_items",
    {
      description: "Lista tarefas confirmadas da versão mais recente do resumo da reunião.",
      inputSchema: knowledgePageInput,
      outputSchema: actionItemPageOutput,
      annotations: { readOnlyHint: true },
    },
    (input, { signal }) => readMeeting("action_items", input, actionItemPageOutput, signal),
  );
  await server.connect(new StdioServerTransport());
}

await main().catch(() => {
  process.stderr.write("Não foi possível iniciar o servidor MCP do Pauta.\n");
  process.exitCode = 1;
});
