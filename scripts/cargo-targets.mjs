function normalizeManifestPath(manifestPath) {
  return manifestPath.replaceAll("\\", "/").toLowerCase();
}

export function planCargoTestRuns({
  hasRootCargo,
  hasTauriCargo,
  tauriManifestPath,
  rootWorkspaceMembers,
}) {
  const runs = [];

  if (hasRootCargo) {
    runs.push({ label: "Cargo test (workspace)", args: ["test", "--workspace"] });
  }

  if (hasTauriCargo) {
    const normalizedTauri = normalizeManifestPath(tauriManifestPath);
    const coveredByWorkspace =
      hasRootCargo &&
      rootWorkspaceMembers.some((member) => normalizeManifestPath(member) === normalizedTauri);

    if (!coveredByWorkspace) {
      runs.push({
        label: "Cargo test (desktop)",
        args: ["test", "--manifest-path", tauriManifestPath],
      });
    }
  }

  return runs;
}
