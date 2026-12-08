CREATE TYPE "automation_event_type" AS ENUM ('meeting.processed');

CREATE TABLE "automation_outbox_events" (
    "id" UUID NOT NULL,
    "event_type" "automation_event_type" NOT NULL,
    "summary_version_id" TEXT NOT NULL,
    "summary_revision" INTEGER NOT NULL CHECK ("summary_revision" > 0),
    "created_at" TIMESTAMP(3) NOT NULL DEFAULT CURRENT_TIMESTAMP,

    CONSTRAINT "automation_outbox_events_pkey" PRIMARY KEY ("id"),
    CONSTRAINT "automation_outbox_events_summary_version_id_fkey"
        FOREIGN KEY ("summary_version_id") REFERENCES "summary_versions"("id")
        ON DELETE CASCADE ON UPDATE CASCADE
);

CREATE UNIQUE INDEX "automation_outbox_events_summary_revision_key"
    ON "automation_outbox_events" ("summary_version_id", "summary_revision", "event_type");
