import type { MeetingStatus, MeetingVisibility, PaginatedResponse } from "@pauta/shared";

export interface Session {
  accessToken: string;
  expiresAt: string;
  user: { name: string };
}

export interface Workspace {
  id: string;
  name: string;
}

export interface Meeting {
  id: string;
  title: string;
  workspaceId: string;
  startedAt: string;
  status: MeetingStatus;
  visibility: MeetingVisibility;
}

export class ApiError extends Error {
  constructor(readonly status: number) {
    super("Falha na API do Pauta.");
  }
}

async function request(path: string, init: RequestInit = {}, token?: string) {
  const headers = new Headers(init.headers);
  if (token) headers.set("authorization", `Bearer ${token}`);
  const timeout = AbortSignal.timeout(12_000);
  const response = await fetch(path, {
    ...init,
    headers,
    signal: init.signal ? AbortSignal.any([init.signal, timeout]) : timeout,
    credentials: "omit",
    redirect: "error",
    cache: "no-store",
  });
  if (!response.ok) throw new ApiError(response.status);
  return response;
}

export async function signIn(email: string, password: string): Promise<Session> {
  const response = await request("/v1/auth/login", {
    method: "POST",
    headers: { "content-type": "application/json" },
    body: JSON.stringify({ email, password }),
  });
  const { accessToken, expiresAt, user }: Session = await response.json();
  if (!accessToken || !Number.isFinite(Date.parse(expiresAt))) throw new Error("Sessão inválida.");
  return { accessToken, expiresAt, user: { name: user.name } };
}

export async function signOut(token: string): Promise<void> {
  await request("/v1/auth/logout", { method: "POST" }, token);
}

export async function listWorkspaces(token: string, signal: AbortSignal): Promise<Workspace[]> {
  const response = await request("/v1/workspaces", { signal }, token);
  const { items }: { items: Workspace[] } = await response.json();
  return items;
}

export async function listMeetings(
  token: string,
  workspaceId: string,
  cursor: string | null,
  signal: AbortSignal,
): Promise<PaginatedResponse<Meeting>> {
  const params = new URLSearchParams({ workspaceId });
  if (cursor !== null) params.set("cursor", cursor);
  const response = await request(`/v1/meetings?${params}`, { signal }, token);
  const page: PaginatedResponse<Meeting> = await response.json();
  if (page.items.some((meeting) => meeting.workspaceId !== workspaceId)) {
    throw new Error("Resposta fora do workspace atual.");
  }
  return page;
}
