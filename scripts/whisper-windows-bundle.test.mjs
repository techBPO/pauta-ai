import { existsSync, mkdtempSync, rmdirSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import fc from "fast-check";
import { expect, it } from "vitest";
import { stageWhisper } from "../apps/desktop/scripts/build-windows-installer.mjs";

it("rejeita arquivos diferentes do release fixado antes de extrair o motor", () => {
  const temporary = mkdtempSync(join(tmpdir(), "pauta-whisper-test-"));
  const resources = join(temporary, "whisper");
  try {
    fc.assert(
      fc.property(fc.uint8Array({ maxLength: 256 }), (bytes) => {
        expect(() => stageWhisper(Buffer.from(bytes), resources)).toThrow(/SHA-256/);
        expect(existsSync(resources)).toBe(false);
      }),
    );
  } finally {
    rmdirSync(temporary);
  }
});
