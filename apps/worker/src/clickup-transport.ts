import { type ClickupConfig, isClickupAccessToken, isClickupNumericId } from "@pauta/database";
import type { DeliveryPreparation, DeliveryResult } from "./deliver-automation.ts";

const API = "https://api.clickup.com/api/v2";
const MAX_RESPONSE_BYTES = 1024 * 1024;

function fields(value: unknown): Record<string, unknown> {
  return value && typeof value === "object" ? (value as Record<string, unknown>) : {};
}

async function readJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader();
  if (!reader) throw new Error("clickup_response_invalid");
  const chunks: Buffer[] = [];
  let bytes = 0;
  try {
    for (;;) {
      const { value, done } = await reader.read();
      if (done) break;
      bytes += value.byteLength;
      if (bytes > MAX_RESPONSE_BYTES) throw new Error("clickup_response_invalid");
      chunks.push(Buffer.from(value));
    }
    return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
  } finally {
    await reader.cancel().catch(() => {});
  }
}

type ReadResult =
  | { kind: "ok"; body: unknown }
  | { kind: "retry"; code: string; httpStatus?: number; retryAfterMs?: number }
  | { kind: "rejected"; code: string; httpStatus?: number };

export async function prepareClickup(
  config: ClickupConfig,
  assigneeId: string,
  fetcher: typeof fetch = fetch,
): Promise<DeliveryPreparation> {
  const { workspaceId, listId, accessToken } = config;
  if (
    !isClickupNumericId(workspaceId) ||
    !isClickupNumericId(listId) ||
    !isClickupNumericId(assigneeId) ||
    !isClickupAccessToken(accessToken)
  )
    return { kind: "rejected", code: "clickup_configuration_invalid" };

  const request = (path: string, method: "GET" | "POST", body?: string) =>
    fetcher(`${API}${path}`, {
      method,
      body,
      headers: {
        authorization: `Bearer ${accessToken}`,
        accept: "application/json",
        ...(body === undefined ? {} : { "content-type": "application/json" }),
      },
      redirect: "error",
      signal: AbortSignal.timeout(3_000),
    });

  async function read(path: string): Promise<ReadResult> {
    let response: Response;
    try {
      response = await request(path, "GET");
    } catch {
      return { kind: "retry", code: "clickup_unavailable" };
    }
    if (!response.ok) {
      await response.body?.cancel().catch(() => {});
      const httpStatus = response.status;
      if (httpStatus === 429) {
        const resetAt = Number(response.headers.get("x-ratelimit-reset")) * 1_000;
        const retryAfterMs = Number.isSafeInteger(resetAt) ? Math.max(0, resetAt - Date.now()) : 0;
        if (retryAfterMs > 86_400_000) {
          return { kind: "rejected", code: "clickup_rate_limited", httpStatus };
        }
        return { kind: "retry", code: "clickup_rate_limited", httpStatus, retryAfterMs };
      }
      return httpStatus >= 500 || httpStatus === 408
        ? { kind: "retry", code: "clickup_unavailable", httpStatus }
        : { kind: "rejected", code: "clickup_access_denied", httpStatus };
    }
    try {
      return { kind: "ok", body: await readJson(response) };
    } catch {
      return { kind: "rejected", code: "clickup_response_invalid", httpStatus: response.status };
    }
  }

  const [list, workspace, listMembers] = await Promise.all([
    read(`/list/${listId}`),
    read(`/team/${workspaceId}/space?archived=false`),
    read(`/list/${listId}/member`),
  ]);
  if (list.kind !== "ok") return list;
  const spaceId = fields(fields(list.body).space).id;
  if (
    String(fields(list.body).id) !== listId ||
    (typeof spaceId !== "string" && typeof spaceId !== "number")
  ) {
    return { kind: "rejected", code: "clickup_list_mismatch" };
  }
  if (workspace.kind !== "ok") return workspace;
  const spaces = fields(workspace.body).spaces;
  if (
    !Array.isArray(spaces) ||
    !spaces.some((space) => String(fields(space).id) === String(spaceId))
  ) {
    return { kind: "rejected", code: "clickup_list_mismatch" };
  }
  if (listMembers.kind !== "ok") return listMembers;
  const members = fields(listMembers.body).members;
  if (
    !Array.isArray(members) ||
    !members.some((member) => String(fields(member).id) === assigneeId)
  ) {
    return { kind: "rejected", code: "clickup_assignee_unavailable" };
  }

  return {
    kind: "ready",
    async send({ runId, actionItemTitle }): Promise<DeliveryResult> {
      if (!actionItemTitle?.trim())
        return { status: "cancelled", code: "clickup_item_unavailable" };
      let httpStatus: number | undefined;
      try {
        const response = await request(
          `/list/${listId}/task`,
          "POST",
          JSON.stringify({
            name: actionItemTitle,
            assignees: [Number(assigneeId)],
            description: `Pauta run ${runId}`,
          }),
        );
        httpStatus = response.status;
        if (!response.ok) {
          await response.body?.cancel().catch(() => {});
          return {
            status: httpStatus >= 500 || httpStatus === 408 ? "uncertain" : "rejected",
            httpStatus,
          };
        }
        const id = fields(await readJson(response)).id;
        if (typeof id === "string" && /^[a-zA-Z0-9_-]{1,80}$/.test(id)) {
          return { status: "delivered", httpStatus, externalTaskId: id };
        }
        return { status: "uncertain", code: "clickup_response_invalid", httpStatus };
      } catch {
        return { status: "uncertain", code: "response_unavailable", httpStatus };
      }
    },
  };
}
