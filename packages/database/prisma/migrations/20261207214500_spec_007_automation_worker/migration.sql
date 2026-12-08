CREATE TYPE "automation_action" AS ENUM ('clickup', 'webhook');

ALTER TABLE "automation_outbox_events"
    ADD COLUMN "next_queue_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    ADD COLUMN "processed_at" TIMESTAMP(3);

CREATE INDEX "automation_outbox_events_due_idx"
    ON "automation_outbox_events" ("processed_at", "next_queue_at", "id");

CREATE TABLE "automation_rules" (
    "id" UUID NOT NULL,
    "workspace_id" UUID NOT NULL,
    "name" TEXT NOT NULL,
    "action" "automation_action" NOT NULL,
    "meeting_type" "MeetingType",
    "requires_decision" BOOLEAN NOT NULL DEFAULT false,
    "requires_action_item" BOOLEAN NOT NULL DEFAULT false,
    "enabled" BOOLEAN NOT NULL DEFAULT true,
    "revision" INTEGER NOT NULL DEFAULT 1 CHECK ("revision" > 0),
    "effective_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "automation_rules_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "automation_rules_workspace_id_fkey"
        FOREIGN KEY ("workspace_id") REFERENCES "workspaces"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE INDEX "automation_rules_workspace_id_id_idx" ON "automation_rules" ("workspace_id", "id");

CREATE TABLE "automation_runs" (
    "id" UUID NOT NULL,
    "event_id" UUID NOT NULL,
    "rule_id" UUID NOT NULL,
    "rule_revision" INTEGER NOT NULL CHECK ("rule_revision" > 0),
    "action" "automation_action" NOT NULL,
    "item_key" TEXT NOT NULL,
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,
    "approved_at" TIMESTAMP(3),
    "approved_by_id" UUID,

    CONSTRAINT "automation_runs_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "automation_runs_event_id_fkey"
        FOREIGN KEY ("event_id") REFERENCES "automation_outbox_events"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "automation_runs_rule_id_fkey"
        FOREIGN KEY ("rule_id") REFERENCES "automation_rules"("id")
        ON DELETE CASCADE ON UPDATE CASCADE,
    CONSTRAINT "automation_runs_approved_by_id_fkey"
        FOREIGN KEY ("approved_by_id") REFERENCES "users"("id")
        ON DELETE SET NULL ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "automation_runs_event_rule_action_item_key"
    ON "automation_runs" ("event_id", "rule_id", "action", "item_key");
CREATE INDEX "automation_runs_rule_id_idx" ON "automation_runs" ("rule_id");
