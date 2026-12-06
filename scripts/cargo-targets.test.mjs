import { describe, expect, it } from "vitest";
import { planCargoTestRuns } from "./cargo-targets.mjs";

describe("planCargoTestRuns", () => {
  it("retorna lista vazia quando nenhum Cargo.toml de produto existe", () => {
    expect(
      planCargoTestRuns({
        hasRootCargo: false,
        hasTauriCargo: false,
        tauriManifestPath: "/repo/apps/desktop/src-tauri/Cargo.toml",
        rootWorkspaceMembers: [],
      }),
    ).toEqual([]);
  });

  it("executa apenas o desktop quando só existe o manifesto Tauri", () => {
    expect(
      planCargoTestRuns({
        hasRootCargo: false,
        hasTauriCargo: true,
        tauriManifestPath: "/repo/apps/desktop/src-tauri/Cargo.toml",
        rootWorkspaceMembers: [],
      }),
    ).toEqual([
      {
        label: "Cargo test (desktop)",
        args: ["test", "--manifest-path", "/repo/apps/desktop/src-tauri/Cargo.toml"],
      },
    ]);
  });

  it("executa workspace e desktop quando ambos existem e o desktop está fora da workspace", () => {
    expect(
      planCargoTestRuns({
        hasRootCargo: true,
        hasTauriCargo: true,
        tauriManifestPath: "/repo/apps/desktop/src-tauri/Cargo.toml",
        rootWorkspaceMembers: ["/repo/crates/core/Cargo.toml"],
      }),
    ).toEqual([
      { label: "Cargo test (workspace)", args: ["test", "--workspace"] },
      {
        label: "Cargo test (desktop)",
        args: ["test", "--manifest-path", "/repo/apps/desktop/src-tauri/Cargo.toml"],
      },
    ]);
  });

  it("não duplica o desktop quando ele já é membro da workspace raiz", () => {
    expect(
      planCargoTestRuns({
        hasRootCargo: true,
        hasTauriCargo: true,
        tauriManifestPath: "C:\\repo\\apps\\desktop\\src-tauri\\Cargo.toml",
        rootWorkspaceMembers: ["c:/repo/apps/desktop/src-tauri/Cargo.toml"],
      }),
    ).toEqual([{ label: "Cargo test (workspace)", args: ["test", "--workspace"] }]);
  });
});
