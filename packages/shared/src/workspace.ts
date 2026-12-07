export const WORKSPACE_ROLES = ["owner", "admin", "member", "viewer"] as const;
export type WorkspaceRole = (typeof WORKSPACE_ROLES)[number];

export const MEETING_VISIBILITIES = ["private", "shared", "workspace"] as const;
export type MeetingVisibility = (typeof MEETING_VISIBILITIES)[number];

export const MEETING_TYPES = ["technical", "commercial", "management", "general"] as const;
export type MeetingType = (typeof MEETING_TYPES)[number];

export interface AuthUser {
  id: string;
  email: string;
  name: string;
  createdAt: string;
}

export interface WorkspaceSummary {
  id: string;
  name: string;
  slug: string;
  role: WorkspaceRole;
  createdAt: string;
}

export interface WorkspaceMember {
  userId: string;
  email: string;
  name: string;
  role: WorkspaceRole;
  joinedAt: string;
}

export interface MeetingShareGrant {
  userId: string;
  email: string;
  name: string;
  grantedById: string;
  createdAt: string;
}
