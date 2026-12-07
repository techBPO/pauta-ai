import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  authorizeMeetingDelete,
  authorizeMeetingRead,
  authorizeMeetingShare,
  authorizeMeetingWrite,
  authorizeWorkspaceMemberMutation,
  canCreateMeetingInWorkspace,
  canDeleteMeeting,
  canReadMeeting,
  canShareMeeting,
  canWriteMeeting,
  type MeetingAuthzTarget,
  type WorkspaceActor,
} from "./authz.ts";
import { MEETING_VISIBILITIES, WORKSPACE_ROLES, type WorkspaceRole } from "./workspace.ts";

const userIdArb = fc.constantFrom("u-1", "u-2", "u-3", "u-4");
const workspaceIdArb = fc.constantFrom("ws-a", "ws-b");
const roleOrNullArb = fc.constantFrom<WorkspaceRole | null>(...WORKSPACE_ROLES, null);
const visibilityArb = fc.constantFrom(...MEETING_VISIBILITIES);

const actorArb: fc.Arbitrary<WorkspaceActor> = fc.record({
  userId: userIdArb,
  workspaceId: workspaceIdArb,
  role: roleOrNullArb,
});

const meetingArb: fc.Arbitrary<MeetingAuthzTarget> = fc.record({
  workspaceId: workspaceIdArb,
  ownerId: userIdArb,
  ownerIsActiveMember: fc.boolean(),
  visibility: visibilityArb,
  sharedWithUserIds: fc.uniqueArray(userIdArb, { maxLength: 4 }),
});

describe("authz (INV-07 — RBAC, tenant e visibilidade)", () => {
  it("propriedade INV-07: não-membro ou outro workspace sempre recebe 404 em todas as operações de reunião", () => {
    fc.assert(
      fc.property(actorArb, meetingArb, (actor, meeting) => {
        const isSameActiveMember = actor.role !== null && actor.workspaceId === meeting.workspaceId;
        if (isSameActiveMember) return;

        expect(canReadMeeting(actor, meeting)).toBe(false);
        expect(canWriteMeeting(actor, meeting)).toBe(false);
        expect(canShareMeeting(actor, meeting)).toBe(false);
        expect(canDeleteMeeting(actor, meeting)).toBe(false);

        expect(authorizeMeetingRead(actor, meeting)).toEqual({
          allowed: false,
          status: 404,
          code: "not_found",
        });
        expect(authorizeMeetingWrite(actor, meeting)).toEqual({
          allowed: false,
          status: 404,
          code: "not_found",
        });
        expect(authorizeMeetingShare(actor, meeting)).toEqual({
          allowed: false,
          status: 404,
          code: "not_found",
        });
        expect(authorizeMeetingDelete(actor, meeting)).toEqual({
          allowed: false,
          status: 404,
          code: "not_found",
        });
      }),
      { numRuns: 300 },
    );
  });

  it("propriedade INV-07: owner/admin nunca têm acesso implícito a reunião private de outro membro", () => {
    fc.assert(
      fc.property(
        fc.constantFrom<WorkspaceRole>("owner", "admin"),
        userIdArb,
        userIdArb,
        fc.boolean(),
        fc.uniqueArray(userIdArb, { maxLength: 4 }),
        (role, actorId, ownerId, ownerIsActiveMember, sharedWithUserIds) => {
          fc.pre(actorId !== ownerId);
          const actor: WorkspaceActor = { userId: actorId, workspaceId: "ws-a", role };
          const meeting: MeetingAuthzTarget = {
            workspaceId: "ws-a",
            ownerId,
            ownerIsActiveMember,
            visibility: "private",
            sharedWithUserIds,
          };

          expect(canReadMeeting(actor, meeting)).toBe(false);
          expect(canWriteMeeting(actor, meeting)).toBe(false);
          expect(canShareMeeting(actor, meeting)).toBe(false);
          expect(canDeleteMeeting(actor, meeting)).toBe(false);
          expect(authorizeMeetingRead(actor, meeting).allowed).toBe(false);
          expect(authorizeMeetingDelete(actor, meeting)).toEqual({
            allowed: false,
            status: 404,
            code: "not_found",
          });
        },
      ),
      { numRuns: 200 },
    );
  });

  it("propriedade: toda permissão de mutação/exclusão implica leitura (precedência 404 sem exceção)", () => {
    fc.assert(
      fc.property(actorArb, meetingArb, (actor, meeting) => {
        const readable = canReadMeeting(actor, meeting);
        if (canWriteMeeting(actor, meeting)) expect(readable).toBe(true);
        if (canShareMeeting(actor, meeting)) expect(readable).toBe(true);
        if (canDeleteMeeting(actor, meeting)) expect(readable).toBe(true);

        if (!readable) {
          expect(authorizeMeetingWrite(actor, meeting)).toEqual({
            allowed: false,
            status: 404,
            code: "not_found",
          });
          expect(authorizeMeetingShare(actor, meeting)).toEqual({
            allowed: false,
            status: 404,
            code: "not_found",
          });
          expect(authorizeMeetingDelete(actor, meeting)).toEqual({
            allowed: false,
            status: 404,
            code: "not_found",
          });
        } else {
          const writeDecision = authorizeMeetingWrite(actor, meeting);
          if (!writeDecision.allowed) expect(writeDecision.status).toBe(403);
          const shareDecision = authorizeMeetingShare(actor, meeting);
          if (!shareDecision.allowed) expect(shareDecision.status).toBe(403);
          const deleteDecision = authorizeMeetingDelete(actor, meeting);
          if (!deleteDecision.allowed) expect(deleteDecision.status).toBe(403);
        }
      }),
      { numRuns: 300 },
    );
  });

  it("regras de viewer, dono rebaixado e exclusão de reunião órfã pelo owner", () => {
    const viewerOwner: WorkspaceActor = { userId: "u-1", workspaceId: "ws-a", role: "viewer" };
    const ownPrivate: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: true,
      visibility: "private",
      sharedWithUserIds: [],
    };
    expect(canCreateMeetingInWorkspace(viewerOwner, "ws-a")).toBe(false);
    expect(authorizeMeetingRead(viewerOwner, ownPrivate)).toEqual({ allowed: true });
    expect(authorizeMeetingWrite(viewerOwner, ownPrivate)).toEqual({
      allowed: false,
      status: 403,
      code: "forbidden",
    });
    expect(authorizeMeetingShare(viewerOwner, ownPrivate)).toEqual({
      allowed: false,
      status: 403,
      code: "forbidden",
    });
    // Dono rebaixado a viewer mantém o direito de excluir a própria reunião
    expect(authorizeMeetingDelete(viewerOwner, ownPrivate)).toEqual({ allowed: true });

    // Owner do workspace pode excluir reunião órfã workspace, ou shared onde ele é leitor
    const wsOwner: WorkspaceActor = { userId: "u-2", workspaceId: "ws-a", role: "owner" };
    const orphanWorkspace: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: false,
      visibility: "workspace",
      sharedWithUserIds: [],
    };
    const orphanSharedNotRecipient: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: false,
      visibility: "shared",
      sharedWithUserIds: ["u-3"],
    };
    const orphanSharedRecipient: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: false,
      visibility: "shared",
      sharedWithUserIds: ["u-2", "u-3"],
    };
    expect(authorizeMeetingDelete(wsOwner, orphanWorkspace)).toEqual({ allowed: true });
    expect(authorizeMeetingDelete(wsOwner, orphanSharedNotRecipient)).toEqual({
      allowed: false,
      status: 404,
      code: "not_found",
    });
    expect(authorizeMeetingDelete(wsOwner, orphanSharedRecipient)).toEqual({ allowed: true });
  });

  it("gestão de membros: apenas owner promove/altera/remove owner; não-membro recebe 404 e member/viewer recebem 403", () => {
    const owner: WorkspaceActor = { userId: "u-1", workspaceId: "ws-a", role: "owner" };
    const admin: WorkspaceActor = { userId: "u-2", workspaceId: "ws-a", role: "admin" };
    const member: WorkspaceActor = { userId: "u-3", workspaceId: "ws-a", role: "member" };
    const outsider: WorkspaceActor = { userId: "u-4", workspaceId: "ws-b", role: "owner" };

    expect(authorizeWorkspaceMemberMutation(outsider, "ws-a", "member", "viewer")).toEqual({
      allowed: false,
      status: 404,
      code: "not_found",
    });
    expect(authorizeWorkspaceMemberMutation(member, "ws-a", "viewer", "member")).toEqual({
      allowed: false,
      status: 403,
      code: "forbidden",
    });
    expect(authorizeWorkspaceMemberMutation(admin, "ws-a", "member", "viewer")).toEqual({
      allowed: true,
    });
    expect(authorizeWorkspaceMemberMutation(admin, "ws-a", "member", "owner")).toEqual({
      allowed: false,
      status: 403,
      code: "forbidden",
    });
    expect(authorizeWorkspaceMemberMutation(admin, "ws-a", "owner", "admin")).toEqual({
      allowed: false,
      status: 403,
      code: "forbidden",
    });
    expect(authorizeWorkspaceMemberMutation(admin, "ws-a", "owner", null)).toEqual({
      allowed: false,
      status: 403,
      code: "forbidden",
    });
    expect(authorizeWorkspaceMemberMutation(owner, "ws-a", "member", "owner")).toEqual({
      allowed: true,
    });
    expect(authorizeWorkspaceMemberMutation(owner, "ws-a", "owner", "admin")).toEqual({
      allowed: true,
    });
  });
});
