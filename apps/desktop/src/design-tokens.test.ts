import { readdirSync, readFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { formatSpeakerSource } from "./lib/format.ts";

const DESKTOP_SRC = resolve(import.meta.dirname);
const INDEX_CSS_PATH = resolve(DESKTOP_SRC, "index.css");
const PACKAGE_JSON_PATH = resolve(DESKTOP_SRC, "..", "package.json");

function parseCssVariables(css: string, selector: string): Record<string, string> {
  const escaped = selector.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
  const match = css.match(new RegExp(`${escaped}\\s*\\{([\\s\\S]*?)\\}`));
  if (!match) {
    throw new Error(`Seletor ${selector} não encontrado em index.css`);
  }
  const block = match[1] ?? "";
  const vars: Record<string, string> = {};
  for (const [, name, value] of block.matchAll(/(--[a-z0-9-]+):\s*(#[0-9a-fA-F]{6})\b/g)) {
    if (name && value) {
      vars[name] = value.toLowerCase();
    }
  }
  return vars;
}

function relativeLuminance(hex: string): number {
  const [r = 0, g = 0, b = 0] = [1, 3, 5]
    .map((offset) => Number.parseInt(hex.slice(offset, offset + 2), 16) / 255)
    .map((c) => (c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4));
  return 0.2126 * r + 0.7152 * g + 0.0722 * b;
}

function contrastRatio(fgHex: string, bgHex: string): number {
  const l1 = relativeLuminance(fgHex);
  const l2 = relativeLuminance(bgHex);
  const lighter = Math.max(l1, l2);
  const darker = Math.min(l1, l2);
  return (lighter + 0.05) / (darker + 0.05);
}

function walkSourceFiles(dir: string): string[] {
  const out: string[] = [];
  for (const entry of readdirSync(dir, { withFileTypes: true })) {
    const full = join(dir, entry.name);
    if (entry.isDirectory()) {
      out.push(...walkSourceFiles(full));
    } else if (/\.(ts|tsx|css)$/.test(entry.name) && !entry.name.includes(".test.")) {
      out.push(full);
    }
  }
  return out;
}

describe("design system executável (tokens WCAG, reduced-motion, fontes offline e paleta)", () => {
  const css = readFileSync(INDEX_CSS_PATH, "utf8");

  it("mantém contraste WCAG AA em todos os pares de texto e foco nos temas claro e escuro", () => {
    const pairs: Array<[string, string, number]> = [
      ["--text-primary", "--bg-canvas", 4.5],
      ["--text-primary", "--bg-surface", 4.5],
      ["--text-secondary", "--bg-canvas", 4.5],
      ["--text-secondary", "--bg-surface", 4.5],
      ["--text-muted", "--bg-canvas", 4.5],
      ["--text-muted", "--bg-surface", 4.5],
      ["--action-primary-fg", "--action-primary", 4.5],
      ["--danger", "--bg-canvas", 4.5],
      ["--danger", "--danger-tint", 4.5],
      ["--warning", "--bg-canvas", 4.5],
      ["--warning", "--warning-tint", 4.5],
      ["--success", "--bg-canvas", 4.5],
      ["--success", "--success-tint", 4.5],
      ["--border-focus", "--bg-canvas", 3.0],
    ];

    for (const [theme, selector] of [
      ["light", ":root"],
      ["dark", ".dark"],
    ] as const) {
      const vars = parseCssVariables(css, selector);
      for (const [fg, bg, minRatio] of pairs) {
        const fgHex = vars[fg];
        const bgHex = vars[bg];
        expect(fgHex, `${theme}: token ${fg} ausente`).toBeDefined();
        expect(bgHex, `${theme}: token ${bg} ausente`).toBeDefined();
        if (!fgHex || !bgHex) continue;
        const ratio = contrastRatio(fgHex, bgHex);
        expect(
          ratio,
          `${theme}: contraste ${fg} (${fgHex}) sobre ${bg} (${bgHex}) = ${ratio.toFixed(2)} < ${minRatio}`,
        ).toBeGreaterThanOrEqual(minRatio);
      }
    }
  });

  it("empacota fontes Geist localmente sem CDN externo", () => {
    expect(css).toContain('@import "@fontsource/geist-sans/400.css";');
    expect(css).toContain('@import "@fontsource/geist-mono/400.css";');
    expect(css).not.toMatch(/https?:\/\/fonts\.googleapis\.com/i);

    const pkg = JSON.parse(readFileSync(PACKAGE_JSON_PATH, "utf8")) as {
      dependencies?: Record<string, string>;
    };
    expect(pkg.dependencies?.["@fontsource/geist-sans"]).toBeDefined();
    expect(pkg.dependencies?.["@fontsource/geist-mono"]).toBeDefined();
  });

  it("condiciona todas as animações em index.css a prefers-reduced-motion", () => {
    // Valida todo seletor que contenha `animation:` (ex.: `.animate-*`, `.shimmer-bar`),
    // garantindo que cada declaração esteja dentro de `@media (prefers-reduced-motion: no-preference)`.
    const animationLines = [...css.matchAll(/^[ \t]*animation\s*:/gm)];
    expect(animationLines.length).toBeGreaterThan(0);

    let depth = 0;
    let inNoPreferenceDepth: number | null = null;
    const unprotectedAnimations: number[] = [];
    const lines = css.split(/\r?\n/);

    for (let i = 0; i < lines.length; i += 1) {
      const line = lines[i] ?? "";
      if (/@media\s*\(\s*prefers-reduced-motion\s*:\s*no-preference\s*\)/.test(line)) {
        inNoPreferenceDepth = depth + 1;
      }
      if (/^[ \t]*animation\s*:/.test(line) && inNoPreferenceDepth === null) {
        unprotectedAnimations.push(i + 1);
      }
      for (const ch of line) {
        if (ch === "{") depth += 1;
        else if (ch === "}") {
          depth -= 1;
          if (inNoPreferenceDepth !== null && depth < inNoPreferenceDepth) {
            inNoPreferenceDepth = null;
          }
        }
      }
    }

    expect(unprotectedAnimations).toEqual([]);
    expect(css).toMatch(/@media\s*\(prefers-reduced-motion:\s*reduce\)/);
  });

  it("proíbe paletas roxo/neon e glassmorphism decorativo nos componentes do desktop", () => {
    const forbiddenTailwind =
      /\b(?:bg|text|border|from|via|to)-(?:purple|violet|fuchsia|pink|indigo)-\d{2,3}\b|\bbackdrop-blur-(?:sm|md|lg|xl|2xl)\b/;
    const violations: string[] = [];

    for (const file of walkSourceFiles(DESKTOP_SRC)) {
      const content = readFileSync(file, "utf8");
      if (forbiddenTailwind.test(content)) {
        violations.push(file);
      }
    }

    expect(violations).toEqual([]);
  });

  it("usa rótulos canônicos Você/Remoto para interlocutores e números tabulares em componentes com timestamps", () => {
    expect(formatSpeakerSource("microphone")).toBe("Você");
    expect(formatSpeakerSource("system")).toBe("Remoto");

    const componentsDir = resolve(DESKTOP_SRC, "components");
    const missingTabular: string[] = [];
    for (const file of walkSourceFiles(componentsDir)) {
      if (!file.endsWith(".tsx")) continue;
      const content = readFileSync(file, "utf8");
      if (
        content.includes("formatDurationMs(") &&
        !/font-mono-tabular|tabular-nums/.test(content)
      ) {
        missingTabular.push(file);
      }
    }
    expect(missingTabular).toEqual([]);
  });
});
