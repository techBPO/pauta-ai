import type { MeetingVisibility, WorkspaceRole } from "./workspace.ts";

export interface WorkspaceActor {
  userId: string;
  workspaceId: string;
  /** Papel ativo do usuário no workspace alvo; `null` indica que não é membro ativo. */
  role: WorkspaceRole | null;
}

export interface MeetingAuthzTarget {
  workspaceId: string;
  ownerId: string;
  ownerIsActiveMember: boolean;
  visibility: MeetingVisibility;
  sharedWithUserIds: readonly string[];
}

export type AuthzDecision =
  | { allowed: true }
  | { allowed: false; status: 403 | 404; code: "forbidden" | "not_found" };

const ALLOWED: AuthzDecision = { allowed: true };
const NOT_FOUND: AuthzDecision = { allowed: false, status: 404, code: "not_found" };
const FORBIDDEN: AuthzDecision = { allowed: false, status: 403, code: "forbidden" };

export function isActiveWorkspaceMember(
  actor: WorkspaceActor,
  targetWorkspaceId: string,
): actor is WorkspaceActor & { role: WorkspaceRole } {
  return actor.role !== null && actor.workspaceId === targetWorkspaceId;
}

export function canCreateMeetingInWorkspace(
  actor: WorkspaceActor,
  targetWorkspaceId: string,
): boolean {
  if (!isActiveWorkspaceMember(actor, targetWorkspaceId)) return false;
  return actor.role !== "viewer";
}

export function canReadMeeting(actor: WorkspaceActor, meeting: MeetingAuthzTarget): boolean {
  if (!isActiveWorkspaceMember(actor, meeting.workspaceId)) return false;
  if (meeting.ownerId === actor.userId) return true;
  if (meeting.visibility === "workspace") return true;
  if (meeting.visibility === "shared") {
    return meeting.sharedWithUserIds.includes(actor.userId);
  }
  return false;
}

export function canWriteMeeting(actor: WorkspaceActor, meeting: MeetingAuthzTarget): boolean {
  if (!isActiveWorkspaceMember(actor, meeting.workspaceId)) return false;
  return meeting.ownerId === actor.userId && actor.role !== "viewer";
}

export function canShareMeeting(actor: WorkspaceActor, meeting: MeetingAuthzTarget): boolean {
  return canWriteMeeting(actor, meeting);
}

/**
 * Exige `canReadMeeting` sempre (sem exceções à precedência 404):
 * - O próprio dono pode excluir mesmo se rebaixado para `viewer` (direito de exclusão).
 * - Um `owner` do workspace pode excluir uma reunião órfã não-privada apenas quando já a lê
 *   (`workspace`, ou `shared` onde o próprio `owner` consta em `sharedWithUserIds`).
 */
export function canDeleteMeeting(actor: WorkspaceActor, meeting: MeetingAuthzTarget): boolean {
  if (!canReadMeeting(actor, meeting)) return false;
  if (meeting.ownerId === actor.userId) return true;
  return actor.role === "owner" && !meeting.ownerIsActiveMember && meeting.visibility !== "private";
}

export function canManageWorkspaceMembers(
  actor: WorkspaceActor,
  targetWorkspaceId: string,
  targetCurrentRole: WorkspaceRole | null,
  nextRole: WorkspaceRole | null,
): boolean {
  if (!isActiveWorkspaceMember(actor, targetWorkspaceId)) return false;
  if (actor.role !== "owner" && actor.role !== "admin") return false;
  const touchesOwner = targetCurrentRole === "owner" || nextRole === "owner";
  if (touchesOwner && actor.role !== "owner") return false;
  return true;
}

export function authorizeMeetingRead(
  actor: WorkspaceActor,
  meeting: MeetingAuthzTarget,
): AuthzDecision {
  return canReadMeeting(actor, meeting) ? ALLOWED : NOT_FOUND;
}

export function authorizeMeetingWrite(
  actor: WorkspaceActor,
  meeting: MeetingAuthzTarget,
): AuthzDecision {
  if (!canReadMeeting(actor, meeting)) return NOT_FOUND;
  return canWriteMeeting(actor, meeting) ? ALLOWED : FORBIDDEN;
}

export function authorizeMeetingShare(
  actor: WorkspaceActor,
  meeting: MeetingAuthzTarget,
): AuthzDecision {
  if (!canReadMeeting(actor, meeting)) return NOT_FOUND;
  return canShareMeeting(actor, meeting) ? ALLOWED : FORBIDDEN;
}

export function authorizeMeetingDelete(
  actor: WorkspaceActor,
  meeting: MeetingAuthzTarget,
): AuthzDecision {
  if (!canReadMeeting(actor, meeting)) return NOT_FOUND;
  return canDeleteMeeting(actor, meeting) ? ALLOWED : FORBIDDEN;
}

export function authorizeWorkspaceCreateMeeting(
  actor: WorkspaceActor,
  targetWorkspaceId: string,
): AuthzDecision {
  if (!isActiveWorkspaceMember(actor, targetWorkspaceId)) return NOT_FOUND;
  return canCreateMeetingInWorkspace(actor, targetWorkspaceId) ? ALLOWED : FORBIDDEN;
}

export function authorizeWorkspaceMemberMutation(
  actor: WorkspaceActor,
  targetWorkspaceId: string,
  targetCurrentRole: WorkspaceRole | null,
  nextRole: WorkspaceRole | null,
): AuthzDecision {
  if (!isActiveWorkspaceMember(actor, targetWorkspaceId)) return NOT_FOUND;
  return canManageWorkspaceMembers(actor, targetWorkspaceId, targetCurrentRole, nextRole)
    ? ALLOWED
    : FORBIDDEN;
}
