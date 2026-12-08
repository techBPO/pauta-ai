import fc from "fast-check";
import { expect, it } from "vitest";

it("recusa um destino com resposta DNS interna mesmo se houver um endereço público", async () => {
  const { prepareWebhook } = await import("./webhook-transport.ts");
  await fc.assert(
    fc.asyncProperty(
      fc.tuple(
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 0, max: 255 }),
        fc.integer({ min: 1, max: 254 }),
      ),
      fc.boolean(),
      async ([second, third, fourth], internalFirst) => {
        const internal = `10.${second}.${third}.${fourth}`;
        const publicIp = "93.184.215.14";
        const addresses = internalFirst ? [internal, publicIp] : [publicIp, internal];
        const prepared = await prepareWebhook(
          "https://receiver.example/event",
          async () => addresses,
        );
        expect(prepared).toEqual({ kind: "blocked", reason: "destination_blocked" });
      },
    ),
  );
});
