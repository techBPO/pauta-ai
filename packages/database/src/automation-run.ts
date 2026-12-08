interface RunRevision {
  ruleRevision: number;
  rule: { enabled: boolean; revision: number; workspaceId: string };
  event: {
    summaryRevision: number;
    summaryVersion: {
      id: string;
      revision: number;
      meeting: { workspaceId: string; summaryVersions: Array<{ id: string }> };
    };
  };
}

export function isCurrentAutomationRun(run: RunRevision): boolean {
  const { summaryVersion, summaryRevision } = run.event;
  return (
    run.rule.enabled &&
    run.rule.revision === run.ruleRevision &&
    run.rule.workspaceId === summaryVersion.meeting.workspaceId &&
    summaryVersion.revision === summaryRevision &&
    summaryVersion.meeting.summaryVersions[0]?.id === summaryVersion.id
  );
}
