import { describe, expect, it } from "vitest";
import { createLocalId } from "./index.ts";

describe("createLocalId (UUIDv7)", () => {
  it("gera UUIDv7 válido conforme RFC 9562", () => {
    const id = createLocalId(1_700_000_000_000);
    expect(id).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-7[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  });

  it("preserva ordem lexicográfica entre timestamps crescentes e evita colisões", () => {
    const older = createLocalId(1_700_000_000_000);
    const newer = createLocalId(1_700_000_001_000);
    expect(older < newer).toBe(true);

    const batch = new Set(Array.from({ length: 100 }, () => createLocalId()));
    expect(batch.size).toBe(100);
  });
});
