import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  authorizeMeetingDelete,
  authorizeMeetingRead,
  authorizeMeetingShare,
  authorizeMeetingWrite,
  authorizeWorkspaceCreateMeeting,
  authorizeWorkspaceMemberMutation,
  canCreateMeetingInWorkspace,
  canDeleteMeeting,
  canManageWorkspaceMembers,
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

/**
 * Oráculo independente da matriz de autorização da Spec 005 (R1.2), usado para
 * verificar casos positivos e negativos de forma exaustiva contra a implementação.
 */
function expectedMeetingAuthzFromSpec(actor: WorkspaceActor, meeting: MeetingAuthzTarget) {
  const inWorkspace = actor.role !== null && actor.workspaceId === meeting.workspaceId;
  const isOwner = actor.userId === meeting.ownerId;
  const isRecipient = meeting.sharedWithUserIds.includes(actor.userId);

  const canRead =
    inWorkspace &&
    (isOwner ||
      meeting.visibility === "workspace" ||
      (meeting.visibility === "shared" && isRecipient));
  const canWrite = inWorkspace && isOwner && actor.role !== "viewer";
  const canShare = canWrite;
  const canDelete =
    canRead &&
    (isOwner ||
      (actor.role === "owner" && !meeting.ownerIsActiveMember && meeting.visibility !== "private"));

  return { canRead, canWrite, canShare, canDelete };
}

describe("authz (INV-07 — RBAC, tenant e visibilidade)", () => {
  it("propriedade INV-07: matriz completa de leitura/escrita/compartilhamento/exclusão bate com a Spec 005 R1.2 (casos positivos e negativos)", () => {
    fc.assert(
      fc.property(actorArb, meetingArb, (actor, meeting) => {
        const expected = expectedMeetingAuthzFromSpec(actor, meeting);

        expect(canReadMeeting(actor, meeting)).toBe(expected.canRead);
        expect(canWriteMeeting(actor, meeting)).toBe(expected.canWrite);
        expect(canShareMeeting(actor, meeting)).toBe(expected.canShare);
        expect(canDeleteMeeting(actor, meeting)).toBe(expected.canDelete);

        expect(authorizeMeetingRead(actor, meeting)).toEqual(
          expected.canRead ? { allowed: true } : { allowed: false, status: 404, code: "not_found" },
        );

        const expectedDecision = (allowed: boolean) =>
          !expected.canRead
            ? { allowed: false, status: 404, code: "not_found" }
            : allowed
              ? { allowed: true }
              : { allowed: false, status: 403, code: "forbidden" };

        expect(authorizeMeetingWrite(actor, meeting)).toEqual(expectedDecision(expected.canWrite));
        expect(authorizeMeetingShare(actor, meeting)).toEqual(expectedDecision(expected.canShare));
        expect(authorizeMeetingDelete(actor, meeting)).toEqual(
          expectedDecision(expected.canDelete),
        );
      }),
      { numRuns: 500 },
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

  it("casos explícitos positivos e negativos: leitura workspace/shared, bloqueio 403 para não-dono leitor, viewer e reunião órfã", () => {
    const memberReader: WorkspaceActor = { userId: "u-2", workspaceId: "ws-a", role: "member" };
    const sharedMeeting: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: true,
      visibility: "shared",
      sharedWithUserIds: ["u-2"],
    };
    const workspaceMeeting: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: true,
      visibility: "workspace",
      sharedWithUserIds: [],
    };

    // Não-dono autorizado lê reuniões shared e workspace, mas recebe 403 ao tentar escrever/compartilhar/excluir
    for (const meeting of [sharedMeeting, workspaceMeeting]) {
      expect(authorizeMeetingRead(memberReader, meeting)).toEqual({ allowed: true });
      expect(authorizeMeetingWrite(memberReader, meeting)).toEqual({
        allowed: false,
        status: 403,
        code: "forbidden",
      });
      expect(authorizeMeetingShare(memberReader, meeting)).toEqual({
        allowed: false,
        status: 403,
        code: "forbidden",
      });
      expect(authorizeMeetingDelete(memberReader, meeting)).toEqual({
        allowed: false,
        status: 403,
        code: "forbidden",
      });
    }

    // Dono rebaixado a viewer mantém leitura e exclusão da própria reunião, mas recebe 403 em escrita/compartilhamento
    const viewerOwner: WorkspaceActor = { userId: "u-1", workspaceId: "ws-a", role: "viewer" };
    const ownPrivate: MeetingAuthzTarget = {
      workspaceId: "ws-a",
      ownerId: "u-1",
      ownerIsActiveMember: true,
      visibility: "private",
      sharedWithUserIds: [],
    };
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
    expect(authorizeMeetingDelete(viewerOwner, ownPrivate)).toEqual({ allowed: true });

    // Owner do workspace exclui reunião órfã apenas quando também a lê (sem exceção à precedência 404)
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

  it("propriedade: criação de reunião no workspace e gestão de membros cobrem todos os papéis com precedência 404/403", () => {
    fc.assert(
      fc.property(
        actorArb,
        workspaceIdArb,
        roleOrNullArb,
        roleOrNullArb,
        (actor, targetWorkspaceId, targetCurrentRole, nextRole) => {
          const isActiveMember = actor.role !== null && actor.workspaceId === targetWorkspaceId;

          // Criação de reunião: owner/admin/member -> permitido; viewer -> 403; fora -> 404
          const expectedCreate = isActiveMember && actor.role !== "viewer";
          expect(canCreateMeetingInWorkspace(actor, targetWorkspaceId)).toBe(expectedCreate);
          expect(authorizeWorkspaceCreateMeeting(actor, targetWorkspaceId)).toEqual(
            !isActiveMember
              ? { allowed: false, status: 404, code: "not_found" }
              : expectedCreate
                ? { allowed: true }
                : { allowed: false, status: 403, code: "forbidden" },
          );

          // Gestão de membros: owner gerencia qualquer papel; admin gerencia apenas não-owners; member/viewer -> 403; fora -> 404
          const touchesOwner = targetCurrentRole === "owner" || nextRole === "owner";
          const expectedManage =
            isActiveMember && (actor.role === "owner" || (actor.role === "admin" && !touchesOwner));
          expect(
            canManageWorkspaceMembers(actor, targetWorkspaceId, targetCurrentRole, nextRole),
          ).toBe(expectedManage);
          expect(
            authorizeWorkspaceMemberMutation(actor, targetWorkspaceId, targetCurrentRole, nextRole),
          ).toEqual(
            !isActiveMember
              ? { allowed: false, status: 404, code: "not_found" }
              : expectedManage
                ? { allowed: true }
                : { allowed: false, status: 403, code: "forbidden" },
          );
        },
      ),
      { numRuns: 300 },
    );
  });
});
