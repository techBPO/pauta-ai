import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { extname, resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();

function listTrackedFiles() {
  const out = execFileSync("git", ["ls-files"], {
    cwd: ROOT,
    encoding: "utf8",
  });
  return out
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

function stripLineAndBlockComments(source) {
  return source.replace(/\/\*[\s\S]*?\*\//g, "").replace(/\/\/.*$/gm, "");
}

function readUtf8(relPath) {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

describe("governança mecânica do repositório (regras executáveis)", () => {
  const tracked = listTrackedFiles();

  it("proíbe n8n e 9router em manifestos, lockfiles e código de produto", () => {
    const manifestFiles = tracked.filter(
      (f) =>
        f.endsWith("package.json") ||
        f.endsWith("pnpm-lock.yaml") ||
        f.endsWith("Cargo.toml") ||
        f.endsWith("Cargo.lock"),
    );

    // Detecta pacote exato ou prefixado/sufixado com delimitadores comuns (ex.: n8n-nodes-base, @scope/n8n, 9router-cli).
    const forbiddenDepPattern = /(?:^|["'/\s@_-])(n8n|9router)(?:["'/\s@:_-]|$)/im;
    expect(forbiddenDepPattern.test('"n8n-nodes-base": "^1.0.0"')).toBe(true);
    expect(forbiddenDepPattern.test('"9router-cli": "^0.1.0"')).toBe(true);
    expect(forbiddenDepPattern.test('"fast-check": "^4.11.0"')).toBe(false);
    const violations = [];

    for (const file of manifestFiles) {
      if (file.startsWith("spikes/")) continue;
      const content = readUtf8(file);
      if (forbiddenDepPattern.test(content)) {
        violations.push(file);
      }
    }

    const codeFiles = tracked.filter(
      (f) =>
        (f.startsWith("apps/") || f.startsWith("packages/")) &&
        /\.(ts|tsx|js|mjs|cjs|rs)$/.test(f) &&
        !f.includes(".test."),
    );
    const forbiddenImportPattern =
      /(?:from\s+["'][^"']*(?:n8n|9router)[^"']*["']|require\(["'][^"']*(?:n8n|9router)[^"']*["']\)|use\s+[a-z0-9_:]*?(?:n8n|9router))/i;

    for (const file of codeFiles) {
      const content = readUtf8(file);
      if (forbiddenImportPattern.test(content)) {
        violations.push(file);
      }
    }

    expect(violations).toEqual([]);
  });

  it("proíbe .env, chaves privadas e credenciais reais no Git", () => {
    const forbiddenPathViolations = tracked.filter((file) => {
      const base = file.split("/").pop() ?? "";
      if (base === ".env" || (base.startsWith(".env.") && base !== ".env.example")) {
        return true;
      }
      const ext = extname(base).toLowerCase();
      if (ext === ".pem" || ext === ".key" || ext === ".p12" || ext === ".pfx") {
        return true;
      }
      if (base === "id_rsa" || base === "id_ed25519") {
        return true;
      }
      return false;
    });
    expect(forbiddenPathViolations).toEqual([]);

    const secretPatterns = [
      /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/,
      /\bsk-(?:proj|ant|live)-[A-Za-z0-9_-]{20,}\b/,
      /\bghp_[A-Za-z0-9]{36}\b/,
      /\bgithub_pat_[A-Za-z0-9_]{22,}\b/,
      /\bAKIA[0-9A-Z]{16}\b/,
    ];

    const secretViolations = [];
    for (const file of tracked) {
      if (file === "scripts/repo-governance.test.mjs") continue;
      if (/\.(png|ico|jpg|jpeg|webp|woff2?|ttf|otf|onnx|bin)$/i.test(file)) continue;
      const content = readUtf8(file);
      for (const pattern of secretPatterns) {
        if (pattern.test(content)) {
          secretViolations.push(`${file} (${pattern.source})`);
        }
      }
    }

    expect(secretViolations).toEqual([]);
  });

  it("proíbe arquivos de áudio binário commitados no Git", () => {
    const audioExts = new Set([".wav", ".mp3", ".m4a", ".ogg", ".flac", ".webm", ".opus", ".aac"]);
    const audioFiles = tracked.filter((file) => audioExts.has(extname(file).toLowerCase()));
    expect(audioFiles).toEqual([]);
  });

  it("proíbe extração de tokens de outros aplicativos para o Codex", () => {
    const productCode = tracked.filter(
      (f) =>
        (f.startsWith("apps/") || f.startsWith("packages/")) &&
        /\.(ts|tsx|js|mjs|cjs|rs)$/.test(f) &&
        !f.includes(".test.") &&
        !f.includes("/tests/"),
    );

    const forbiddenPatterns = [/\.codex[/\\]+auth\.json/i, /\.chatgpt[/\\]+/i, /OPENAI_API_KEY/];

    const violations = [];
    for (const file of productCode) {
      const content = stripLineAndBlockComments(readUtf8(file));
      for (const pattern of forbiddenPatterns) {
        if (pattern.test(content)) {
          violations.push(`${file} (${pattern.source})`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("proíbe imports de captura de áudio no pipeline do Codex e ai-engine", () => {
    const aiFiles = tracked.filter(
      (f) =>
        (f.startsWith("packages/ai-engine/src/") ||
          f.startsWith("apps/desktop/src-tauri/src/ai/")) &&
        /\.(ts|rs)$/.test(f) &&
        !f.includes(".test."),
    );

    const audioImportPattern =
      /(?:crate::capture::(?:wasapi|temp|mixer|resampler)|wasapi|cpal|hound|whisper_rs|AudioFrame)/;
    const violations = [];
    for (const file of aiFiles) {
      const content = stripLineAndBlockComments(readUtf8(file));
      if (audioImportPattern.test(content)) {
        violations.push(file);
      }
    }

    expect(violations).toEqual([]);
  });

  it("mantém CSP do desktop sem CDNs externos (fontes e scripts locais — INV-04)", () => {
    const confPath = "apps/desktop/src-tauri/tauri.conf.json";
    if (!existsSync(resolve(ROOT, confPath))) return;
    const conf = JSON.parse(readUtf8(confPath));
    const csp = String(conf?.app?.security?.csp ?? "");
    expect(csp.length).toBeGreaterThan(0);

    // Permite apenas http://ipc.localhost para o bridge Tauri; bloqueia qualquer CDN http(s).
    const externalUrls = [...csp.matchAll(/https?:\/\/[^\s;]+/gi)]
      .map((m) => m[0])
      .filter((u) => u !== "http://ipc.localhost");
    expect(externalUrls).toEqual([]);
  });

  it("verifica integridade dos links de cobertura em docs/invariantes.md quando presente", () => {
    const invPath = resolve(ROOT, "docs/invariantes.md");
    if (!existsSync(invPath)) return;

    const content = readFileSync(invPath, "utf8");
    const missingTargets = [];
    const testedWithoutTestFile = [];

    for (const line of content.split(/\r?\n/)) {
      if (!line.startsWith("| INV-")) continue;
      const cells = line.split("|").map((c) => c.trim());
      const id = cells[1];
      const status = cells[4];
      const coverage = cells[5] ?? "";

      const links = [...coverage.matchAll(/\]\(\.\.\/([^)#]+)\)/g)].map((m) => m[1]);
      for (const relTarget of links) {
        if (!existsSync(resolve(ROOT, relTarget))) {
          missingTargets.push(`${id}: ${relTarget}`);
        }
      }

      if (status === "testada") {
        const hasTestLink = links.some(
          (t) => t.includes(".test.") || t.includes("/tests/") || t.endsWith(".rs"),
        );
        if (!hasTestLink) {
          testedWithoutTestFile.push(id);
        }
      }
    }

    expect(missingTargets).toEqual([]);
    expect(testedWithoutTestFile).toEqual([]);
  });

  it("mantém AGENTS.md enxuto (<= 1500 bytes) para evitar regressão de prosa não verificável", () => {
    const agentsPath = resolve(ROOT, "AGENTS.md");
    expect(existsSync(agentsPath)).toBe(true);
    const bytes = Buffer.byteLength(readFileSync(agentsPath, "utf8"), "utf8");
    expect(bytes).toBeLessThanOrEqual(1500);
  });

  it("garante que os testes de propriedade de autorização exercitam ownerIsActiveMember", () => {
    const authzTestPath = "packages/shared/src/authz.test.ts";
    const content = readUtf8(authzTestPath);
    expect(content).toContain("ownerIsActiveMember");
    expect(content).toMatch(/ownerIsActiveMember:\s*false/);
    expect(content).toMatch(/ownerIsActiveMember:\s*true/);
  });
});
