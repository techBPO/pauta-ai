CREATE TYPE "webhook_delivery_status" AS ENUM (
    'queued', 'sending', 'delivered', 'rejected', 'uncertain', 'cancelled'
);

ALTER TABLE "automation_rules"
    ADD COLUMN "webhook_origin" TEXT,
    ADD COLUMN "webhook_config_box" TEXT,
    ADD CONSTRAINT "automation_rules_webhook_config_check" CHECK (
        ("webhook_origin" IS NULL AND "webhook_config_box" IS NULL) OR
        ("action" = 'webhook' AND "webhook_origin" IS NOT NULL AND "webhook_config_box" IS NOT NULL)
    );

ALTER TABLE "automation_runs"
    ADD COLUMN "webhook_origin" TEXT,
    ADD COLUMN "delivery_status" "webhook_delivery_status",
    ADD COLUMN "delivery_next_at" TIMESTAMP(3),
    ADD COLUMN "delivery_ready_at" TIMESTAMP(3),
    ADD COLUMN "delivery_started_at" TIMESTAMP(3),
    ADD COLUMN "delivery_ended_at" TIMESTAMP(3),
    ADD COLUMN "delivery_attempts" INTEGER NOT NULL DEFAULT 0 CHECK ("delivery_attempts" >= 0),
    ADD COLUMN "delivery_code" TEXT,
    ADD COLUMN "delivery_http_status" INTEGER,
    ADD CONSTRAINT "automation_runs_delivery_approval_check" CHECK (
        "delivery_status" IS NULL OR
        ("action" = 'webhook' AND "webhook_origin" IS NOT NULL AND "approved_at" IS NOT NULL)
    );

CREATE INDEX "automation_runs_delivery_due_idx"
    ON "automation_runs" ("delivery_status", "delivery_next_at");
