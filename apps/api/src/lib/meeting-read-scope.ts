import type { Prisma } from "@pauta/database";

export function meetingReadScope(userId: string, workspaceId?: string): Prisma.MeetingWhereInput {
  return {
    workspaceId,
    workspace: { memberships: { some: { userId } } },
    OR: [
      { ownerId: userId },
      { visibility: "workspace" },
      { visibility: "shared", shares: { some: { userId } } },
    ],
  };
}
