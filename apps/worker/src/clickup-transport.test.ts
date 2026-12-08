import fc from "fast-check";
import { expect, it } from "vitest";

it("bloqueia a criação se a lista ou o responsável estiver fora do destino confirmado", async () => {
  const { prepareClickup } = await import("./clickup-transport.ts");
  await fc.assert(
    fc.asyncProperty(
      fc.integer({ min: 2, max: 1_000_000 }),
      fc.boolean(),
      async (otherId, wrongWorkspace) => {
        const methods: string[] = [];
        const fetcher: typeof fetch = async (input, init) => {
          methods.push(init?.method ?? "GET");
          switch (new URL(String(input)).pathname) {
            case "/api/v2/list/202":
              return Response.json({ id: "202", space: { id: "1" } });
            case "/api/v2/team/101/space":
              return Response.json({ spaces: [{ id: wrongWorkspace ? String(otherId) : "1" }] });
            case "/api/v2/list/202/member":
              return Response.json({ members: [{ id: wrongWorkspace ? 1 : otherId }] });
            default:
              return Response.json({}, { status: 404 });
          }
        };
        const result = await prepareClickup(
          { workspaceId: "101", listId: "202", accessToken: "CANARIO_TOKEN_CLICKUP_SINTETICO" },
          "1",
          fetcher,
        );
        expect(result).toEqual({
          kind: "rejected",
          code: wrongWorkspace ? "clickup_list_mismatch" : "clickup_assignee_unavailable",
        });
        expect(methods).not.toContain("POST");
      },
    ),
  );
});
