import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath, pathToFileURL } from "node:url";

const whisperArchive = {
  url: "https://github.com/ggml-org/whisper.cpp/releases/download/b5907/whisper-bin-x64.zip",
  sha256: "ecca07b277d943e9b9f4712856a144b857271a6b333104e511e1988e80db582b",
};

const runtimeFiles = [
  "whisper-cli.exe",
  "whisper.dll",
  "ggml.dll",
  "ggml-base.dll",
  "ggml-cpu-alderlake.dll",
  "ggml-cpu-cannonlake.dll",
  "ggml-cpu-cascadelake.dll",
  "ggml-cpu-haswell.dll",
  "ggml-cpu-icelake.dll",
  "ggml-cpu-sandybridge.dll",
  "ggml-cpu-skylakex.dll",
  "ggml-cpu-sse42.dll",
  "ggml-cpu-x64.dll",
];

export function stageWhisper(archive, directory) {
  if (createHash("sha256").update(archive).digest("hex") !== whisperArchive.sha256) {
    throw new Error("O SHA-256 do pacote Windows do Whisper diverge do release b5907.");
  }

  mkdirSync(directory);
  // O tar do Windows precisa do diretório central do ZIP para localizar todos os arquivos.
  const zip = join(directory, "whisper-bin-x64.zip");
  writeFileSync(zip, archive, { flag: "wx" });
  const entries = runtimeFiles.map((name) => `Release/${name}`);
  execFileSync("tar.exe", ["-xf", zip, "-C", directory, ...entries], { stdio: "inherit" });
  return Object.fromEntries(
    runtimeFiles.map((name) => [join(directory, "Release", name), `whisper/${name}`]),
  );
}

async function buildWindowsLocal() {
  if (process.platform !== "win32") throw new Error("O instalador do Pauta exige Windows.");

  const response = await fetch(whisperArchive.url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok) throw new Error(`Falha ao baixar o Whisper b5907 (HTTP ${response.status}).`);
  const archive = Buffer.from(await response.arrayBuffer());

  const desktop = fileURLToPath(new URL("../", import.meta.url));
  const target = join(desktop, "src-tauri", "target");
  mkdirSync(target, { recursive: true });
  const resolvedTarget = realpathSync(target);
  const staging = realpathSync(mkdtempSync(join(resolvedTarget, "pilot-whisper-")));
  if (dirname(staging) !== resolvedTarget) throw new Error("Diretório temporário fora do target.");

  try {
    const resources = stageWhisper(archive, join(staging, "runtime"));
    const overlay = join(staging, "bundle.json");
    writeFileSync(overlay, JSON.stringify({ bundle: { resources } }));

    const cli = fileURLToPath(import.meta.resolve("@tauri-apps/cli/tauri.js"));
    execFileSync(
      process.execPath,
      [
        cli,
        "build",
        "--config",
        "src-tauri/tauri.pilot-local.conf.json",
        "--config",
        overlay,
        "--target",
        "x86_64-pc-windows-msvc",
        "--ci",
        "--no-sign",
        "--",
        "--locked",
      ],
      { cwd: desktop, stdio: "inherit" },
    );
  } finally {
    rmSync(staging, { recursive: true, force: true });
  }
}

if (process.argv[1] && pathToFileURL(process.argv[1]).href === import.meta.url) {
  await buildWindowsLocal();
}
