import { PrismaPg } from "@prisma/adapter-pg";
import { Pool } from "pg";
import { type Prisma, PrismaClient } from "../dist/generated/prisma/client.ts";

export type {
  ActionItem,
  AuditLog,
  AuthSession,
  CaptureGap,
  Decision,
  DeletedMeetingTombstone,
  Meeting,
  MeetingShare,
  MeetingType,
  MeetingVisibility,
  Membership,
  Note,
  SummaryVersion,
  TranscriptSegment,
  User,
  Workspace,
  WorkspaceRole,
} from "../dist/generated/prisma/client.ts";
export { Prisma, PrismaClient } from "../dist/generated/prisma/client.ts";
export { isCurrentAutomationRun } from "./automation-run.ts";
export {
  type ClickupConfig,
  isClickupAccessToken,
  isClickupNumericId,
  readClickupConfig,
  readClickupKey,
  sealClickupConfig,
} from "./clickup-config.ts";
export {
  assertDisposableDatabaseUrl,
  type DisposableDatabaseTarget,
} from "./disposable.ts";
export {
  parseWebhookUrl,
  readWebhookConfig,
  readWebhookKey,
  sealWebhookConfig,
  type WebhookConfig,
} from "./webhook-config.ts";

export interface DatabaseHandle {
  prisma: PrismaClient;
  pool: Pool;
  disconnect: () => Promise<void>;
}

export type TransactionClient = Prisma.TransactionClient;

export const latestSummaryOrder = [
  { createdAt: "desc" },
  { id: "desc" },
] satisfies Prisma.SummaryVersionOrderByWithRelationInput[];

export function normalizeEmail(email: string): string {
  return email.trim().toLowerCase();
}

export function createDatabaseClient(databaseUrl: string): DatabaseHandle {
  const trimmed = databaseUrl.trim();
  if (!trimmed) {
    throw new Error("DATABASE_URL é obrigatória para inicializar o @pauta/database.");
  }

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error("DATABASE_URL inválida para inicializar o @pauta/database.");
  }

  if (parsed.protocol !== "postgres:" && parsed.protocol !== "postgresql:") {
    throw new Error(
      `DATABASE_URL inválida: protocolo "${parsed.protocol}" não é PostgreSQL (use postgres:// ou postgresql://).`,
    );
  }

  const pool = new Pool({ connectionString: trimmed });
  const adapter = new PrismaPg(pool);
  const prisma = new PrismaClient({ adapter });

  return {
    prisma,
    pool,
    disconnect: async () => {
      await prisma.$disconnect();
      await pool.end();
    },
  };
}

/**
 * Adquire lock transacional por `meetingId` para serializar mutações concorrentes
 * (`PUT` vs `DELETE` e limpeza em cascata) evitando ressurreição pós-exclusão (INV-11).
 */
export async function acquireMeetingAdvisoryLock(
  tx: TransactionClient,
  meetingId: string,
): Promise<void> {
  await tx.$executeRaw`SELECT pg_advisory_xact_lock(hashtextextended(${meetingId}, 0))`;
}

/**
 * Adquire lock exclusivo na linha do workspace dentro da transação para serializar
 * alterações de membros e garantir proteção concorrente ao último `owner` (INV-16).
 *
 * Usa `FOR NO KEY UPDATE` (mutuamente exclusivo entre si, porém compatível com
 * `FOR KEY SHARE` adquirido por FKs em `meetings`/`audit_logs`), eliminando
 * inversão de locks (deadlock 40P01) com mutações concorrentes sob `acquireMeetingAdvisoryLock`.
 */
export async function acquireWorkspaceRowLock(
  tx: TransactionClient,
  workspaceId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "workspaces" WHERE "id" = ${workspaceId}::uuid FOR NO KEY UPDATE
  `;
  return rows.length > 0;
}

/**
 * Adquire lock compartilhado (`FOR SHARE`) na linha do workspace para operações que
 * criam `MeetingShare` referenciando membros ativos (`PUT /v1/meetings/:id/sharing`).
 *
 * - Compatível com outros `FOR SHARE` e `FOR KEY SHARE` (não serializa `/sharing` entre si).
 * - Incompatível com `FOR NO KEY UPDATE` de `acquireWorkspaceRowLock`, garantindo que
 *   nenhum `MeetingShare` residual seja gravado em corrida com `DELETE /workspaces/:id/members/:userId`.
 * - Deve ser adquirido ANTES de `acquireMeetingAdvisoryLock` para manter hierarquia estrita sem deadlock.
 */
export async function acquireWorkspaceShareLock(
  tx: TransactionClient,
  workspaceId: string,
): Promise<boolean> {
  const rows = await tx.$queryRaw<Array<{ id: string }>>`
    SELECT "id" FROM "workspaces" WHERE "id" = ${workspaceId}::uuid FOR SHARE
  `;
  return rows.length > 0;
}
