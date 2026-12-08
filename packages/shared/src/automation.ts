import type { MeetingType } from "./workspace.ts";

export type AutomationAction = "webhook" | "clickup";

export interface AutomationRuleInput {
  name: string;
  action: AutomationAction;
  meetingType: MeetingType | null;
  requiresDecision: boolean;
  requiresActionItem: boolean;
  enabled: boolean;
  webhook?: { url: string; signingSecret: string } | null;
  clickup?: { workspaceId: string; listId: string; accessToken: string } | null;
}

export interface AutomationRule extends Omit<AutomationRuleInput, "webhook" | "clickup"> {
  id: string;
  workspaceId: string;
  revision: number;
  webhookOrigin: string | null;
  clickup: { workspaceId: string; listId: string } | null;
}

export type AutomationDeliveryStatus =
  | "queued"
  | "sending"
  | "delivered"
  | "rejected"
  | "uncertain"
  | "cancelled";

export interface AutomationRun {
  id: string;
  meetingId: string;
  meetingTitle: string;
  summaryVersionId: string;
  summaryRevision: number;
  ruleId: string;
  ruleRevision: number;
  action: AutomationAction;
  actionItemId: string | null;
  createdAt: string;
  approvedAt: string | null;
  webhookOrigin: string | null;
  clickup: { workspaceId: string; listId: string; assigneeId: string | null } | null;
  status: "pending_approval" | "approved" | "superseded";
  canApprove: boolean;
  delivery: {
    status: AutomationDeliveryStatus;
    attempts: number;
    code: string | null;
    httpStatus: number | null;
    endedAt: string | null;
    externalTaskId: string | null;
  } | null;
}

export interface AutomationReview {
  run: AutomationRun;
  actionItemTitle: string | null;
}
