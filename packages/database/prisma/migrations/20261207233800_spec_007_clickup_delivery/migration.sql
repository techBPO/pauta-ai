ALTER TYPE "webhook_delivery_status" RENAME TO "automation_delivery_status";

ALTER TABLE "automation_rules"
    ADD COLUMN "clickup_workspace_id" TEXT,
    ADD COLUMN "clickup_list_id" TEXT,
    ADD COLUMN "clickup_config_box" TEXT,
    ADD CONSTRAINT "automation_rules_clickup_config_check" CHECK (
        ("clickup_workspace_id" IS NULL AND "clickup_list_id" IS NULL AND "clickup_config_box" IS NULL) OR
        ("action" = 'clickup' AND "clickup_workspace_id" IS NOT NULL AND "clickup_list_id" IS NOT NULL
            AND "clickup_config_box" IS NOT NULL)
    );

ALTER TABLE "automation_runs"
    ADD COLUMN "clickup_workspace_id" TEXT,
    ADD COLUMN "clickup_list_id" TEXT,
    ADD COLUMN "clickup_assignee_id" TEXT,
    ADD COLUMN "external_task_id" TEXT,
    DROP CONSTRAINT "automation_runs_delivery_approval_check",
    ADD CONSTRAINT "automation_runs_delivery_approval_check" CHECK (
        "delivery_status" IS NULL OR (
            "approved_at" IS NOT NULL AND (
                ("action" = 'webhook' AND "webhook_origin" IS NOT NULL) OR
                ("action" = 'clickup' AND "clickup_workspace_id" IS NOT NULL AND "clickup_list_id" IS NOT NULL
                    AND "clickup_assignee_id" IS NOT NULL)
            )
        )
    );
