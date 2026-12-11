import { spawnSync } from "node:child_process";
import { mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const smoke = fileURLToPath(new URL("../.specs/009-piloto/testar-instalador.ps1", import.meta.url));
// Vetor de teste SHA-256 "abc".
const abcHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

function runSmoke(artifact) {
  const directory = mkdtempSync(join(tmpdir(), "pauta-pilot-test-"));
  const path = join(directory, "fixture.exe");
  writeFileSync(path, artifact);
  try {
    return spawnSync(
      "powershell.exe",
      [
        "-NoProfile",
        "-NonInteractive",
        "-File",
        smoke,
        "-Installer",
        path,
        "-ExpectedSha256",
        abcHash,
        "-PublisherThumbprint",
        "A".repeat(40),
        "-RunInDisposableVm",
      ],
      { encoding: "utf8", timeout: 10_000 },
    );
  } finally {
    unlinkSync(path);
    rmdirSync(directory);
  }
}

describe.skipIf(process.platform !== "win32")("preflight do ensaio do instalador", () => {
  it("recusa o artefato alterado antes de qualquer execução", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 0, max: 2 }),
        fc.integer({ min: 1, max: 255 }),
        (index, mask) => {
          const artifact = Buffer.from("abc");
          artifact[index] ^= mask;
          const result = runSmoke(artifact);
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("SHA-256 divergente");
        },
      ),
      { numRuns: 6 },
    );
  }, 30_000);

  it("exige uma assinatura Authenticode mesmo quando o SHA-256 confere", () => {
    const result = runSmoke(Buffer.from("abc"));
    expect(result.status).toBe(1);
    expect(result.stderr).toContain("assinatura Authenticode");
  });
});
