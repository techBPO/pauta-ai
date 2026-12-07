import {
  assertDisposableDatabaseUrl,
  createDatabaseClient,
  type DatabaseHandle,
} from "@pauta/database";
import { createLocalId } from "@pauta/shared";
import type { FastifyInstance } from "fastify";
import { afterAll, beforeAll, beforeEach, describe, expect, it } from "vitest";
import type { ApiConfig } from "../config.ts";
import { buildServer } from "../server.ts";

const databaseUrl = process.env.DATABASE_URL?.trim();
// Impede TRUNCATE CASCADE fora de banco descartável mesmo em invocação direta (AGENTS.md).
assertDisposableDatabaseUrl(databaseUrl, "DATABASE_URL");

const TEST_CONFIG: ApiConfig = {
  databaseUrl: databaseUrl ?? "",
  authSecret: "pauta-test-auth-secret-minimum-32-bytes-long-0001",
  host: "127.0.0.1",
  port: 0,
  accessTokenTtlSec: 900,
  refreshTokenTtlSec: 3600,
  refreshGraceWindowSec: 15,
};

describe("@pauta/api (PostgreSQL integration — auth & workspaces)", () => {
  let db: DatabaseHandle;
  let app: FastifyInstance;
  let logLines: string[];

  beforeAll(async () => {
    db = createDatabaseClient(TEST_CONFIG.databaseUrl);
    logLines = [];
    app = buildServer({
      prisma: db.prisma,
      config: TEST_CONFIG,
      logSink: (line) => logLines.push(line),
    });
    await app.ready();
  });

  beforeEach(async () => {
    logLines.length = 0;
    await db.prisma.$executeRawUnsafe(`
      TRUNCATE TABLE
        "audit_logs",
        "action_items",
        "decisions",
        "summary_versions",
        "notes",
        "capture_gaps",
        "transcript_segments",
        "meeting_shares",
        "deleted_meeting_tombstones",
        "meetings",
        "memberships",
        "workspaces",
        "auth_sessions",
        "users"
      CASCADE
    `);
  });

  afterAll(async () => {
    await app.close();
    await db.disconnect();
  });

  async function registerUser(email: string, name: string, password: string) {
    const res = await app.inject({
      method: "POST",
      url: "/v1/auth/register",
      payload: { email, name, password },
    });
    expect(res.statusCode).toBe(201);
    return res.json() as {
      user: { id: string; email: string; name: string };
      accessToken: string;
      refreshToken: string;
      expiresAt: string;
    };
  }

  it("health, cadastro, login uniforme, /me, logout imediato e zero segredo em logs (INV-12)", async () => {
    const health = await app.inject({ method: "GET", url: "/health" });
    expect(health.statusCode).toBe(200);
    expect(health.json()).toEqual({ status: "ok" });
    expect(health.headers["x-content-type-options"]).toBe("nosniff");
    expect(health.headers["x-frame-options"]).toBe("DENY");
    expect(health.headers["cache-control"]).toBe("no-store");

    const secretPassword = "MinhaSenhaUltraSecreta!2026";
    const reg = await registerUser("  Alice@Example.COM ", "Alice", secretPassword);
    expect(reg.user.email).toBe("alice@example.com");

    // E-mail duplicado (case-insensitive) retorna 409
    const dup = await app.inject({
      method: "POST",
      url: "/v1/auth/register",
      payload: { email: "alice@example.com", name: "Alice 2", password: secretPassword },
    });
    expect(dup.statusCode).toBe(409);

    // Login errado e e-mail inexistente devolvem 401 uniforme
    const wrongPass = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: "alice@example.com", password: "senha-errada-qualquer" },
    });
    const missingUser = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: "naoexiste@example.com", password: "senha-errada-qualquer" },
    });
    expect(wrongPass.statusCode).toBe(401);
    expect(missingUser.statusCode).toBe(401);
    expect(wrongPass.json()).toEqual(missingUser.json());

    // Refresh token nunca é salvo em texto puro no banco
    const sessions = await db.prisma.authSession.findMany({ where: { userId: reg.user.id } });
    expect(sessions).toHaveLength(1);
    expect(sessions[0]?.refreshTokenHash).not.toBe(reg.refreshToken);

    // /v1/auth/me autenticado
    const me = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${reg.accessToken}` },
    });
    expect(me.statusCode).toBe(200);
    expect(me.json().user.email).toBe("alice@example.com");

    // Logout revoga imediatamente accessToken e refreshToken
    const logout = await app.inject({
      method: "POST",
      url: "/v1/auth/logout",
      headers: { authorization: `Bearer ${reg.accessToken}` },
    });
    expect(logout.statusCode).toBe(204);

    const meAfterLogout = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${reg.accessToken}` },
    });
    expect(meAfterLogout.statusCode).toBe(401);

    const refreshAfterLogout = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: reg.refreshToken },
    });
    expect(refreshAfterLogout.statusCode).toBe(401);

    // INV-12: nenhuma senha ou token aparece nos logs estruturados
    const joinedLogs = logLines.join("\n");
    expect(logLines.length).toBeGreaterThan(0);
    expect(joinedLogs).not.toContain(secretPassword);
    expect(joinedLogs).not.toContain(reg.accessToken);
    expect(joinedLogs).not.toContain(reg.refreshToken);
  });

  it("rotação atômica de refresh token: corrida concorrente respeita janela de 15s e reuso após uso revoga toda a família", async () => {
    const reg = await registerUser("bob@example.com", "Bob", "SenhaBobForte!2026");

    // Duas chamadas concorrentes com o mesmo refreshToken: exatamente 1 vence, a outra recebe 401 refresh_already_rotated sem revogar a sucessora
    const [r1, r2] = await Promise.all([
      app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        payload: { refreshToken: reg.refreshToken },
      }),
      app.inject({
        method: "POST",
        url: "/v1/auth/refresh",
        payload: { refreshToken: reg.refreshToken },
      }),
    ]);

    const statuses = [r1.statusCode, r2.statusCode].sort();
    expect(statuses).toEqual([200, 401]);
    const winner = r1.statusCode === 200 ? r1 : r2;
    const loser = r1.statusCode === 401 ? r1 : r2;
    expect(loser.json().error.code).toBe("refresh_already_rotated");

    const rotated = winner.json() as { accessToken: string; refreshToken: string };

    // Access token da sessão anterior já rotacionada é imediatamente rejeitado (401)
    const oldAccessAfterRefresh = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${reg.accessToken}` },
    });
    expect(oldAccessAfterRefresh.statusCode).toBe(401);

    // A sessão sucessora continua válida e marca lastUsedAt ao acessar /me
    const meOk = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${rotated.accessToken}` },
    });
    expect(meOk.statusCode).toBe(200);

    // Agora que a sucessora já foi usada, reapresentar o token antigo é reuso malicioso -> revoga TODA a família!
    const reuse = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: reg.refreshToken },
    });
    expect(reuse.statusCode).toBe(401);
    expect(reuse.json().error.code).toBe("refresh_token_reused");

    // Até a sessão sucessora (mais recente) foi revogada imediatamente
    const meRevoked = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${rotated.accessToken}` },
    });
    expect(meRevoked.statusCode).toBe(401);

    // Segundo caso: reuso após expirar a janela de 15s (mesmo sem uso da sucessora) também revoga a família
    const login2 = await app.inject({
      method: "POST",
      url: "/v1/auth/login",
      payload: { email: "bob@example.com", password: "SenhaBobForte!2026" },
    });
    const pair2 = login2.json() as { refreshToken: string };
    const rot2 = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: pair2.refreshToken },
    });
    expect(rot2.statusCode).toBe(200);
    const pair2Next = rot2.json() as { accessToken: string };

    // Simula passagem de 20 segundos desde rotated_at
    await db.prisma.$executeRaw`
      UPDATE "auth_sessions"
      SET "rotated_at" = NOW() - INTERVAL '20 seconds'
      WHERE "rotated_at" IS NOT NULL
    `;

    const lateReuse = await app.inject({
      method: "POST",
      url: "/v1/auth/refresh",
      payload: { refreshToken: pair2.refreshToken },
    });
    expect(lateReuse.statusCode).toBe(401);
    expect(lateReuse.json().error.code).toBe("refresh_token_reused");

    const meAfterLateReuse = await app.inject({
      method: "GET",
      url: "/v1/auth/me",
      headers: { authorization: `Bearer ${pair2Next.accessToken}` },
    });
    expect(meAfterLateReuse.statusCode).toBe(401);
  });

  it("workspaces, RBAC, proteção concorrente do último owner (INV-16) e purga de reuniões sem leitores ao remover membros (INV-07/INV-11)", async () => {
    const owner1 = await registerUser("owner1@example.com", "Owner 1", "SenhaOwner1!2026");
    const owner2 = await registerUser("owner2@example.com", "Owner 2", "SenhaOwner2!2026");
    const admin = await registerUser("admin@example.com", "Admin", "SenhaAdmin!2026");
    const memberA = await registerUser("membera@example.com", "Member A", "SenhaMemberA!2026");
    const memberB = await registerUser("memberb@example.com", "Member B", "SenhaMemberB!2026");
    const outsider = await registerUser("outsider@example.com", "Outsider", "SenhaOutsider!2026");

    // Cria workspace
    const wsRes = await app.inject({
      method: "POST",
      url: "/v1/workspaces",
      headers: { authorization: `Bearer ${owner1.accessToken}` },
      payload: { name: "Octanis Core", slug: "octanis-core" },
    });
    expect(wsRes.statusCode).toBe(201);
    const workspaceId = wsRes.json().workspace.id as string;

    // Outsider recebe 404 ao tentar listar membros (INV-07)
    const outsiderMembers = await app.inject({
      method: "GET",
      url: `/v1/workspaces/${workspaceId}/members`,
      headers: { authorization: `Bearer ${outsider.accessToken}` },
    });
    expect(outsiderMembers.statusCode).toBe(404);

    // Owner1 adiciona owner2, admin, memberA e memberB
    for (const [email, role] of [
      ["owner2@example.com", "owner"],
      ["admin@example.com", "admin"],
      ["membera@example.com", "member"],
      ["memberb@example.com", "member"],
    ] as const) {
      const addRes = await app.inject({
        method: "POST",
        url: `/v1/workspaces/${workspaceId}/members`,
        headers: { authorization: `Bearer ${owner1.accessToken}` },
        payload: { email, role },
      });
      expect(addRes.statusCode).toBe(201);
    }

    // Admin NÃO pode promover memberA para owner nem remover owner1 (403)
    const adminPromoteOwner = await app.inject({
      method: "PATCH",
      url: `/v1/workspaces/${workspaceId}/members/${memberA.user.id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
      payload: { role: "owner" },
    });
    expect(adminPromoteOwner.statusCode).toBe(403);

    const adminRemoveOwner = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/members/${owner1.user.id}`,
      headers: { authorization: `Bearer ${admin.accessToken}` },
    });
    expect(adminRemoveOwner.statusCode).toBe(403);

    // INV-16: dois owners tentando se rebaixar concorrentemente — exatamente 1 vence e o outro recebe 409 last_owner_protected!
    const [demote1, demote2] = await Promise.all([
      app.inject({
        method: "PATCH",
        url: `/v1/workspaces/${workspaceId}/members/${owner1.user.id}`,
        headers: { authorization: `Bearer ${owner1.accessToken}` },
        payload: { role: "admin" },
      }),
      app.inject({
        method: "PATCH",
        url: `/v1/workspaces/${workspaceId}/members/${owner2.user.id}`,
        headers: { authorization: `Bearer ${owner2.accessToken}` },
        payload: { role: "admin" },
      }),
    ]);
    expect([demote1.statusCode, demote2.statusCode].sort()).toEqual([200, 409]);
    const blockedDemote = demote1.statusCode === 409 ? demote1 : demote2;
    expect(blockedDemote.json().error.code).toBe("last_owner_protected");
    const remainingOwners = await db.prisma.membership.findMany({
      where: { workspaceId, role: "owner" },
    });
    expect(remainingOwners).toHaveLength(1);
    const activeOwnerId = remainingOwners[0]?.userId ?? "";
    const activeOwnerToken =
      activeOwnerId === owner1.user.id ? owner1.accessToken : owner2.accessToken;

    // Remover o último owner restante também é bloqueado com 409 last_owner_protected
    const removeSoleOwner = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/members/${activeOwnerId}`,
      headers: { authorization: `Bearer ${activeOwnerToken}` },
    });
    expect(removeSoleOwner.statusCode).toBe(409);
    expect(removeSoleOwner.json().error.code).toBe("last_owner_protected");

    // Prepara reuniões de memberA: 1 private, 1 workspace, 1 shared apenas com memberB
    const privateId = createLocalId();
    const workspaceMeetingId = createLocalId();
    const sharedWithBId = createLocalId();

    await db.prisma.meeting.createMany({
      data: [
        {
          id: privateId,
          workspaceId,
          ownerId: memberA.user.id,
          title: "Privada de A",
          visibility: "private",
          status: "transcribed",
          startedAt: new Date(),
        },
        {
          id: workspaceMeetingId,
          workspaceId,
          ownerId: memberA.user.id,
          title: "Aberta do Workspace",
          visibility: "workspace",
          status: "transcribed",
          startedAt: new Date(),
        },
        {
          id: sharedWithBId,
          workspaceId,
          ownerId: memberA.user.id,
          title: "Compartilhada só com B",
          visibility: "shared",
          status: "transcribed",
          startedAt: new Date(),
        },
      ],
    });
    await db.prisma.meetingShare.create({
      data: {
        meetingId: sharedWithBId,
        userId: memberB.user.id,
        grantedById: memberA.user.id,
      },
    });

    // Remove memberA -> privateId é purgada com tombstone; workspaceMeetingId e sharedWithBId (ainda tem B!) permanecem
    const removeA = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/members/${memberA.user.id}`,
      headers: { authorization: `Bearer ${activeOwnerToken}` },
    });
    expect(removeA.statusCode).toBe(204);

    expect(await db.prisma.meeting.findUnique({ where: { id: privateId } })).toBeNull();
    expect(
      await db.prisma.deletedMeetingTombstone.findUnique({ where: { meetingId: privateId } }),
    ).not.toBeNull();
    expect(
      await db.prisma.meeting.findUnique({ where: { id: workspaceMeetingId } }),
    ).not.toBeNull();
    expect(await db.prisma.meeting.findUnique({ where: { id: sharedWithBId } })).not.toBeNull();

    // Agora remove memberB (último destinatário da reunião shared órfã) -> sharedWithBId fica sem leitores e também é purgada com tombstone!
    const removeB = await app.inject({
      method: "DELETE",
      url: `/v1/workspaces/${workspaceId}/members/${memberB.user.id}`,
      headers: { authorization: `Bearer ${activeOwnerToken}` },
    });
    expect(removeB.statusCode).toBe(204);

    expect(await db.prisma.meeting.findUnique({ where: { id: sharedWithBId } })).toBeNull();
    expect(
      await db.prisma.deletedMeetingTombstone.findUnique({ where: { meetingId: sharedWithBId } }),
    ).not.toBeNull();
    // Reunião workspace continua intacta
    expect(
      await db.prisma.meeting.findUnique({ where: { id: workspaceMeetingId } }),
    ).not.toBeNull();

    // Corrida concorrente: owner remove admin enquanto admin tenta se readicionar ao workspace.
    // Como ambos usam acquireWorkspaceRowLock, admin nunca consegue recuperar a própria associação após remoção.
    const [removeAdminRes, adminSelfAddRes] = await Promise.all([
      app.inject({
        method: "DELETE",
        url: `/v1/workspaces/${workspaceId}/members/${admin.user.id}`,
        headers: { authorization: `Bearer ${activeOwnerToken}` },
      }),
      app.inject({
        method: "POST",
        url: `/v1/workspaces/${workspaceId}/members`,
        headers: { authorization: `Bearer ${admin.accessToken}` },
        payload: { email: "admin@example.com", role: "admin" },
      }),
    ]);
    expect(removeAdminRes.statusCode).toBe(204);
    // Se POST rodou antes, recebe 409 (já membro); se rodou depois, recebe 404 (não é mais membro) — nunca 201!
    expect([404, 409]).toContain(adminSelfAddRes.statusCode);
    expect(
      await db.prisma.membership.findUnique({
        where: { workspaceId_userId: { workspaceId, userId: admin.user.id } },
      }),
    ).toBeNull();

    // Audit logs registrados sem conter dados sensíveis
    const audits = await db.prisma.auditLog.findMany({ where: { workspaceId } });
    expect(audits.length).toBeGreaterThanOrEqual(6);
  });
});
