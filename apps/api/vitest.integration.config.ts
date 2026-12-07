import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/*.integration.test.ts"],
    // Compartilha o banco PostgreSQL descartável com TRUNCATE entre casos;
    // executar arquivos em série evita colisão de locks e chaves únicas.
    fileParallelism: false,
  },
});
