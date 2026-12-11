import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { mkdirSync, readdirSync, readFileSync, renameSync, statSync } from "node:fs";
import { basename, join, resolve } from "node:path";

export function readPilotSigning(env) {
  const certificateThumbprint = env.PAUTA_WINDOWS_CERT_THUMBPRINT?.trim().toUpperCase();
  if (!/^[A-F0-9]{40}$/.test(certificateThumbprint ?? "")) {
    throw new Error(
      "Informe PAUTA_WINDOWS_CERT_THUMBPRINT com o thumbprint do certificado aprovado.",
    );
  }

  const timestamp = URL.parse(env.PAUTA_WINDOWS_TIMESTAMP_URL?.trim() ?? "");
  if (
    !timestamp ||
    !["http:", "https:"].includes(timestamp.protocol) ||
    timestamp.username ||
    timestamp.password ||
    timestamp.search ||
    timestamp.hash
  ) {
    throw new Error("Informe PAUTA_WINDOWS_TIMESTAMP_URL com a URL RFC 3161 do provedor.");
  }

  return {
    certificateThumbprint,
    digestAlgorithm: "sha256",
    timestampUrl: timestamp.href,
    tsp: true,
  };
}

function powershell(script, env) {
  return execFileSync("powershell.exe", ["-NoProfile", "-NonInteractive", "-Command", script], {
    encoding: "utf8",
    env: { ...process.env, ...env },
  }).trim();
}

export function preparePilotSigning(env) {
  const windows = readPilotSigning(env);
  const available = powershell(
    String.raw`
      $ErrorActionPreference='Stop'
      $now=Get-Date
      $cert=Get-ChildItem Cert:\CurrentUser\My -CodeSigningCert | Where-Object {
        $_.Thumbprint -eq $env:PAUTA_RELEASE_CERT -and $_.HasPrivateKey -and
        $_.NotBefore -le $now -and $_.NotAfter -gt $now
      }
      [bool]$cert | ConvertTo-Json -Compress
    `,
    { PAUTA_RELEASE_CERT: windows.certificateThumbprint },
  );
  if (available !== "true") {
    throw new Error(
      "O certificado aprovado com chave privada e validade atual precisa estar em CurrentUser\\My.",
    );
  }

  const sevenZip = resolve(
    env.PAUTA_WINDOWS_7ZIP ?? join(env.ProgramFiles ?? "C:/Program Files", "7-Zip", "7z.exe"),
  );
  if (!statSync(sevenZip, { throwIfNoEntry: false })?.isFile()) {
    throw new Error("Instale o 7-Zip ou indique o executável com PAUTA_WINDOWS_7ZIP.");
  }
  return { windows, sevenZip };
}

export function assertPilotSignature(signature, thumbprint, label = "Executável") {
  if (
    signature.status !== "Valid" ||
    signature.type !== "Authenticode" ||
    signature.signer?.toUpperCase() !== thumbprint ||
    signature.timestamped !== true
  ) {
    throw new Error(
      `${label} precisa de uma assinatura Authenticode válida do certificado aprovado com timestamp.`,
    );
  }
}

export function verifyPilotSignature(file, thumbprint) {
  const result = powershell(
    `
      $ErrorActionPreference='Stop'
      $signature=Get-AuthenticodeSignature -LiteralPath $env:PAUTA_RELEASE_FILE
      @{
        status=$signature.Status.ToString()
        type=$signature.SignatureType.ToString()
        signer=$signature.SignerCertificate.Thumbprint
        timestamped=($null -ne $signature.TimeStamperCertificate)
      } | ConvertTo-Json -Compress
    `,
    { PAUTA_RELEASE_FILE: file },
  );
  assertPilotSignature(JSON.parse(result), thumbprint, basename(file));
}

export function finishPilotInstaller(cargoTarget, staging, target, { windows, sevenZip }) {
  const bundle = join(cargoTarget, "x86_64-pc-windows-msvc", "release", "bundle", "nsis");
  const installers = readdirSync(bundle, { withFileTypes: true }).filter(
    (entry) => entry.isFile() && entry.name.endsWith("_x64-setup.exe"),
  );
  if (installers.length !== 1) throw new Error("O build deve produzir um instalador NSIS x64.");

  const installer = join(bundle, installers[0].name);
  verifyPilotSignature(installer, windows.certificateThumbprint);

  const extraction = join(staging, "inspect");
  mkdirSync(extraction);
  execFileSync(sevenZip, ["x", "-y", `-o${extraction}`, installer, "pauta-desktop.exe"]);
  verifyPilotSignature(join(extraction, "pauta-desktop.exe"), windows.certificateThumbprint);

  const sha256 = createHash("sha256").update(readFileSync(installer)).digest("hex");
  const released = join(target, "pilot-releases");
  mkdirSync(released, { recursive: true });
  const destination = join(released, `${basename(installer, ".exe")}-${sha256.slice(0, 12)}.exe`);
  renameSync(installer, destination);
  return { destination, sha256 };
}
