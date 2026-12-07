-- CreateSchema
CREATE SCHEMA IF NOT EXISTS "public";

-- CreateEnum
CREATE TYPE "WorkspaceRole" AS ENUM ('owner', 'admin', 'member', 'viewer');

-- CreateEnum
CREATE TYPE "MeetingType" AS ENUM ('technical', 'commercial', 'management', 'general');

-- CreateEnum
CREATE TYPE "MeetingVisibility" AS ENUM ('private', 'shared', 'workspace');

-- CreateTable
CREATE TABLE "users" (
    "id" UUID NOT NULL,
    "email" TEXT NOT NULL,
    "name" TEXT NOT NULL,
    "password_hash" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "users_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "auth_sessions" (
    "id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "refresh_token_hash" TEXT NOT NULL,
    "family_id" UUID NOT NULL,
    "rotated_at" TIMESTAMP(3),
    "replaced_by_session_id" UUID,
    "expires_at" TIMESTAMP(3) NOT NULL,
    "revoked_at" TIMESTAMP(3),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "last_used_at" TIMESTAMP(3),

    CONSTRAINT "auth_sessions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "workspaces" (
    "id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "slug" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "workspaces_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "memberships" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "user_id" UUID NOT NULL,
    "role" "WorkspaceRole" NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "memberships_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meetings" (
    "id" TEXT NOT NULL,
    "workspace_id" UUID NOT NULL,
    "owner_id" UUID NOT NULL,
    "title" TEXT NOT NULL,
    "type" "MeetingType" NOT NULL DEFAULT 'general',
    "visibility" "MeetingVisibility" NOT NULL DEFAULT 'private',
    "stt_provider" TEXT NOT NULL DEFAULT 'local_whisper',
    "status" TEXT NOT NULL DEFAULT 'draft',
    "failed_stage" TEXT,
    "started_at" TIMESTAMP(3) NOT NULL,
    "ended_at" TIMESTAMP(3),
    "duration_ms" INTEGER NOT NULL DEFAULT 0,
    "billable_duration_ms" INTEGER NOT NULL DEFAULT 0,
    "gap_count" INTEGER NOT NULL DEFAULT 0,
    "interrupted" BOOLEAN NOT NULL DEFAULT false,
    "sync_revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "meetings_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "meeting_shares" (
    "id" UUID NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "user_id" UUID NOT NULL,
    "granted_by_id" UUID NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "meeting_shares_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "deleted_meeting_tombstones" (
    "meeting_id" TEXT NOT NULL,
    "deleted_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "deleted_meeting_tombstones_pkey" PRIMARY KEY ("meeting_id")
);

-- CreateTable
CREATE TABLE "transcript_segments" (
    "id" TEXT NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "end_ms" INTEGER NOT NULL,
    "text" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "speaker_id" TEXT,
    "final" BOOLEAN NOT NULL DEFAULT true,

    CONSTRAINT "transcript_segments_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "capture_gaps" (
    "id" TEXT NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "kind" TEXT NOT NULL,
    "source" TEXT NOT NULL,
    "start_ms" INTEGER NOT NULL,
    "duration_ms" INTEGER NOT NULL,
    "reason" TEXT NOT NULL,

    CONSTRAINT "capture_gaps_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "notes" (
    "id" UUID NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "content" TEXT NOT NULL DEFAULT '',
    "revision" INTEGER NOT NULL DEFAULT 1,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "notes_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "summary_versions" (
    "id" TEXT NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "template_id" TEXT NOT NULL,
    "summary" TEXT NOT NULL,
    "open_questions_json" JSONB NOT NULL,
    "topics_json" JSONB NOT NULL,
    "revision" INTEGER NOT NULL DEFAULT 1,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "updated_at" TIMESTAMP(3) NOT NULL,

    CONSTRAINT "summary_versions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "decisions" (
    "id" TEXT NOT NULL,
    "summary_version_id" TEXT NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "text" TEXT NOT NULL,
    "segment_ids_json" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending_review',

    CONSTRAINT "decisions_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "action_items" (
    "id" TEXT NOT NULL,
    "summary_version_id" TEXT NOT NULL,
    "meeting_id" TEXT NOT NULL,
    "title" TEXT NOT NULL,
    "assignee" TEXT,
    "due_date" TEXT,
    "segment_ids_json" JSONB NOT NULL,
    "status" TEXT NOT NULL DEFAULT 'pending_review',

    CONSTRAINT "action_items_pkey" PRIMARY KEY ("id")
);

-- CreateTable
CREATE TABLE "audit_logs" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "actor_id" UUID NOT NULL,
    "action" TEXT NOT NULL,
    "resource_type" TEXT NOT NULL,
    "resource_id" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "audit_logs_pkey" PRIMARY KEY ("id")
);

-- CreateIndex
CREATE UNIQUE INDEX "users_email_key" ON "users"("email");

-- CreateIndex
CREATE UNIQUE INDEX "auth_sessions_refresh_token_hash_key" ON "auth_sessions"("refresh_token_hash");

-- CreateIndex
CREATE INDEX "auth_sessions_user_id_idx" ON "auth_sessions"("user_id");

-- CreateIndex
CREATE INDEX "auth_sessions_family_id_idx" ON "auth_sessions"("family_id");

-- CreateIndex
CREATE UNIQUE INDEX "workspaces_slug_key" ON "workspaces"("slug");

-- CreateIndex
CREATE INDEX "memberships_user_id_idx" ON "memberships"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "memberships_workspace_id_user_id_key" ON "memberships"("workspace_id", "user_id");

-- CreateIndex
CREATE INDEX "meetings_workspace_id_started_at_id_idx" ON "meetings"("workspace_id", "started_at" DESC, "id" DESC);

-- CreateIndex
CREATE INDEX "meetings_workspace_id_owner_id_idx" ON "meetings"("workspace_id", "owner_id");

-- CreateIndex
CREATE INDEX "meeting_shares_user_id_idx" ON "meeting_shares"("user_id");

-- CreateIndex
CREATE UNIQUE INDEX "meeting_shares_meeting_id_user_id_key" ON "meeting_shares"("meeting_id", "user_id");

-- CreateIndex
CREATE INDEX "transcript_segments_meeting_id_start_ms_idx" ON "transcript_segments"("meeting_id", "start_ms");

-- CreateIndex
CREATE INDEX "capture_gaps_meeting_id_start_ms_idx" ON "capture_gaps"("meeting_id", "start_ms");

-- CreateIndex
CREATE UNIQUE INDEX "notes_meeting_id_key" ON "notes"("meeting_id");

-- CreateIndex
CREATE INDEX "summary_versions_meeting_id_created_at_idx" ON "summary_versions"("meeting_id", "created_at" DESC);

-- CreateIndex
CREATE UNIQUE INDEX "summary_versions_id_meeting_id_key" ON "summary_versions"("id", "meeting_id");

-- CreateIndex
CREATE INDEX "decisions_meeting_id_idx" ON "decisions"("meeting_id");

-- CreateIndex
CREATE INDEX "decisions_summary_version_id_meeting_id_idx" ON "decisions"("summary_version_id", "meeting_id");

-- CreateIndex
CREATE INDEX "action_items_meeting_id_idx" ON "action_items"("meeting_id");

-- CreateIndex
CREATE INDEX "action_items_summary_version_id_meeting_id_idx" ON "action_items"("summary_version_id", "meeting_id");

-- CreateIndex
CREATE INDEX "audit_logs_workspace_id_created_at_idx" ON "audit_logs"("workspace_id", "created_at" DESC);

-- AddForeignKey
ALTER TABLE "auth_sessions" ADD CONSTRAINT "auth_sessions_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "memberships" ADD CONSTRAINT "memberships_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meetings" ADD CONSTRAINT "meetings_owner_id_fkey" FOREIGN KEY ("owner_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_shares" ADD CONSTRAINT "meeting_shares_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_shares" ADD CONSTRAINT "meeting_shares_user_id_fkey" FOREIGN KEY ("user_id") REFERENCES "users"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "meeting_shares" ADD CONSTRAINT "meeting_shares_granted_by_id_fkey" FOREIGN KEY ("granted_by_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "transcript_segments" ADD CONSTRAINT "transcript_segments_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "capture_gaps" ADD CONSTRAINT "capture_gaps_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "notes" ADD CONSTRAINT "notes_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "summary_versions" ADD CONSTRAINT "summary_versions_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_summary_version_id_meeting_id_fkey" FOREIGN KEY ("summary_version_id", "meeting_id") REFERENCES "summary_versions"("id", "meeting_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "decisions" ADD CONSTRAINT "decisions_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_summary_version_id_meeting_id_fkey" FOREIGN KEY ("summary_version_id", "meeting_id") REFERENCES "summary_versions"("id", "meeting_id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "action_items" ADD CONSTRAINT "action_items_meeting_id_fkey" FOREIGN KEY ("meeting_id") REFERENCES "meetings"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_workspace_id_fkey" FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id") ON DELETE CASCADE ON UPDATE CASCADE;

-- AddForeignKey
ALTER TABLE "audit_logs" ADD CONSTRAINT "audit_logs_actor_id_fkey" FOREIGN KEY ("actor_id") REFERENCES "users"("id") ON DELETE RESTRICT ON UPDATE CASCADE;


-- Case-insensitive unique email constraint
CREATE UNIQUE INDEX "users_email_lower_key" ON "users"(lower("email"));

-- CheckConstraints (INV-02, INV-05, INV-06, revisão otimista)
ALTER TABLE "meetings"
  ADD CONSTRAINT "meetings_status_check"
  CHECK ("status" IN ('draft', 'recording', 'paused', 'finalizing', 'transcribed', 'processing', 'ready', 'failed'));

ALTER TABLE "meetings"
  ADD CONSTRAINT "meetings_status_failed_stage_coherence_check"
  CHECK (
    ("status" = 'failed' AND "failed_stage" IS NOT NULL AND "failed_stage" IN ('capture', 'transcription', 'finalization', 'persistence', 'ai_processing'))
    OR
    ("status" <> 'failed' AND "failed_stage" IS NULL)
  );

ALTER TABLE "meetings"
  ADD CONSTRAINT "meetings_durations_revision_check"
  CHECK ("duration_ms" >= 0 AND "billable_duration_ms" >= 0 AND "gap_count" >= 0 AND "sync_revision" >= 1);

ALTER TABLE "transcript_segments"
  ADD CONSTRAINT "transcript_segments_timestamps_check"
  CHECK ("start_ms" >= 0 AND "start_ms" <= "end_ms");

ALTER TABLE "capture_gaps"
  ADD CONSTRAINT "capture_gaps_timestamps_check"
  CHECK ("start_ms" >= 0 AND "duration_ms" >= 0);

ALTER TABLE "notes"
  ADD CONSTRAINT "notes_revision_check"
  CHECK ("revision" >= 1);

ALTER TABLE "summary_versions"
  ADD CONSTRAINT "summary_versions_revision_check"
  CHECK ("revision" >= 1);

ALTER TABLE "decisions"
  ADD CONSTRAINT "decisions_status_check"
  CHECK ("status" IN ('pending_review', 'confirmed', 'dismissed'));

ALTER TABLE "action_items"
  ADD CONSTRAINT "action_items_status_check"
  CHECK ("status" IN ('pending_review', 'confirmed', 'dismissed'));
