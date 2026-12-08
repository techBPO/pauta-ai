import { type PrismaClient, readClickupConfig } from "@pauta/database";
import { prepareClickup } from "./clickup-transport.ts";
import { deliverAutomation } from "./deliver-automation.ts";

export function deliverClickup(
  prisma: PrismaClient,
  runId: string,
  key: Buffer,
  fetcher: typeof fetch = fetch,
): Promise<void> {
  return deliverAutomation(prisma, runId, "clickup", async (destination) => {
    let config: ReturnType<typeof readClickupConfig>;
    try {
      config = readClickupConfig(key, destination.ruleId, destination.box);
    } catch {
      return { kind: "rejected", code: "destination_unreadable" };
    }
    if (
      !destination.clickupAssigneeId ||
      config.workspaceId !== destination.clickupWorkspaceId ||
      config.listId !== destination.clickupListId
    )
      return { kind: "rejected", code: "clickup_configuration_invalid" };
    return prepareClickup(config, destination.clickupAssigneeId, fetcher);
  });
}
