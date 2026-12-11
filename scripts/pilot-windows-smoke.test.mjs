import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmdirSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import fc from "fast-check";
import { describe, expect, it } from "vitest";

const smoke = fileURLToPath(new URL("../.specs/009-piloto/testar-instalador.ps1", import.meta.url));
// Vetor de teste SHA-256 "abc".
const abcHash = "ba7816bf8f01cfea414140de5dae2223b00361a396177a9cb410ff61f20015ad";

function runSmoke(artifact, parentEnv = process.env) {
  const directory = mkdtempSync(join(tmpdir(), "pauta-pilot-test-"));
  const path = join(directory, "fixture.exe");
  writeFileSync(path, artifact);
  // O Windows PowerShell monta seu caminho de módulos quando a variável está ausente.
  const env = Object.fromEntries(
    Object.entries(parentEnv).filter(([name]) => name.toLowerCase() !== "psmodulepath"),
  );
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
      { encoding: "utf8", timeout: 10_000, env },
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

  it("usa os módulos nativos quando o processo pai fornece um caminho incompatível", () => {
    const modules = mkdtempSync(join(tmpdir(), "pauta-powershell-modules-"));
    const utility = join(modules, "Microsoft.PowerShell.Utility");
    mkdirSync(utility);
    const manifest = join(utility, "Microsoft.PowerShell.Utility.psd1");
    const implementation = join(utility, "Microsoft.PowerShell.Utility.psm1");
    try {
      writeFileSync(
        manifest,
        "@{ RootModule='Microsoft.PowerShell.Utility.psm1'; ModuleVersion='99.0'; FunctionsToExport=@('Get-FileHash'); CmdletsToExport=@() }",
      );
      writeFileSync(
        implementation,
        "function Get-FileHash { throw 'Módulo incompatível de teste' }",
      );
      const originalEnv = Object.entries(process.env);
      const otherVariables = originalEnv.filter(([name]) => name.toLowerCase() !== "psmodulepath");
      const inheritedPath = originalEnv.find(
        ([name]) => name.toLowerCase() === "psmodulepath",
      )?.[1];
      const modulePath = inheritedPath ? `${modules};${inheritedPath}` : modules;
      fc.assert(
        fc.property(fc.constantFrom("PSModulePath", "PSMODULEPATH", "psmodulepath"), (name) => {
          const env = Object.fromEntries([...otherVariables, [name, modulePath]]);
          const result = runSmoke(Buffer.from("abc"), env);
          expect(result.status).toBe(1);
          expect(result.stderr).toContain("assinatura Authenticode");
        }),
        { examples: [["PSModulePath"], ["PSMODULEPATH"], ["psmodulepath"]], numRuns: 3 },
      );
    } finally {
      unlinkSync(implementation);
      unlinkSync(manifest);
      rmdirSync(utility);
      rmdirSync(modules);
    }
  }, 30_000);
});
