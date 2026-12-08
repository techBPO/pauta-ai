import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { SEARCH_LIMIT_MAX, SEARCH_QUERY_MAX_CHARS } from "@pauta/shared";
import { z } from "zod";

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

function searchEndpoint(value: string | undefined) {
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
  return new URL("/v1/search", url);
}

function toolError(text: string) {
  return { isError: true, content: [{ type: "text" as const, text }] };
}

async function main() {
  const endpoint = searchEndpoint(process.env.PAUTA_MCP_API_URL);
  const workspaceId = z.uuid().safeParse(process.env.PAUTA_MCP_WORKSPACE_ID?.trim());
  const accessToken = process.env.PAUTA_MCP_ACCESS_TOKEN?.trim();
  if (!endpoint || !workspaceId.success || !accessToken) {
    process.stderr.write(
      "Configure PAUTA_MCP_API_URL, PAUTA_MCP_WORKSPACE_ID e PAUTA_MCP_ACCESS_TOKEN.\n",
    );
    process.exitCode = 1;
    return;
  }

  const server = new McpServer({ name: "pauta", version: "0.1.0" });
  server.registerTool(
    "search_meetings",
    {
      description: "Busca trechos finais de reuniões autorizadas no workspace configurado.",
      inputSchema: searchInput,
      outputSchema: searchOutput,
      annotations: { readOnlyHint: true },
    },
    async (input, { signal }) => {
      try {
        const response = await fetch(endpoint, {
          method: "POST",
          headers: {
            authorization: `Bearer ${accessToken}`,
            "content-type": "application/json",
          },
          body: JSON.stringify({ ...input, workspaceId: workspaceId.data }),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.any([signal, AbortSignal.timeout(10_000)]),
        });

        if (!response.ok) {
          await response.body?.cancel();
          if (response.status === 401) return toolError("Sessão Pauta inválida ou expirada.");
          if (response.status === 403 || response.status === 404) {
            return toolError("Workspace Pauta indisponível.");
          }
          if (response.status === 429) return toolError("Limite de consultas do Pauta atingido.");
          return toolError("Busca indisponível no Pauta.");
        }

        const data = searchOutput.parse(await response.json());
        return {
          structuredContent: data,
          content: [{ type: "text", text: JSON.stringify(data) }],
        };
      } catch {
        return toolError("Busca indisponível no Pauta.");
      }
    },
  );
  await server.connect(new StdioServerTransport());
}

await main().catch(() => {
  process.stderr.write("Não foi possível iniciar o servidor MCP do Pauta.\n");
  process.exitCode = 1;
});
