import { MEETING_STATUSES, MEETING_TYPES, MEETING_VISIBILITIES } from "@pauta/shared";
import { z } from "zod";

const recordId = z.string().regex(/^[A-Za-z0-9._-]{1,128}$/);
export const knowledgePageSize = 10;
const pageSize = z.number().int().min(1).max(knowledgePageSize);
export const knowledgePath = "/v1/meeting-knowledge";
export const meetingInput = z.strictObject({ meetingId: recordId });
export const knowledgePageInput = meetingInput.extend({
  cursor: recordId.optional(),
  limit: pageSize.optional(),
});

export const knowledgeQuery = meetingInput.extend({
  workspaceId: z.uuid(),
  view: z.enum(["meeting", "decisions", "action_items"]),
  cursor: recordId.optional(),
  limit: z.coerce.number().pipe(pageSize).default(knowledgePageSize),
});

const summaryRef = z.object({ id: recordId, revision: z.number().int().positive() });
export const meetingOutput = z.object({
  meeting: z.object({
    id: recordId,
    title: z.string(),
    type: z.enum(MEETING_TYPES),
    status: z.enum(MEETING_STATUSES),
    visibility: z.enum(MEETING_VISIBILITIES),
    startedAt: z.iso.datetime(),
    endedAt: z.iso.datetime().nullable(),
    durationMs: z.number().int(),
  }),
  summary: summaryRef.extend({ text: z.string() }).nullable(),
});

const pageOutput = z.object({
  meetingId: recordId,
  summary: summaryRef.nullable(),
  nextCursor: recordId.nullable(),
});
const evidence = z.object({ id: recordId, segmentIds: z.array(z.string()) });
export const decisionPageOutput = pageOutput.extend({
  items: z.array(evidence.extend({ text: z.string() })).max(knowledgePageSize),
});
export const actionItemPageOutput = pageOutput.extend({
  items: z
    .array(
      evidence.extend({
        title: z.string(),
        assignee: z.string().nullable(),
        dueDate: z.string().nullable(),
      }),
    )
    .max(knowledgePageSize),
});
