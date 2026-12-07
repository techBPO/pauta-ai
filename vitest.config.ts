import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["scripts/**/*.test.{mjs,ts}", "packages/**/*.test.ts", "apps/**/*.test.{ts,tsx}"],
    exclude: [
      "**/node_modules/**",
      "**/dist/**",
      "**/target/**",
      "spikes/**",
      "**/*.integration.test.{ts,tsx,mjs}",
    ],
  },
});
