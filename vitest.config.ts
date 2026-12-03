import { defineConfig } from "vitest/config";

export default defineConfig({ root: ".", test: { include: ["test/**/*.test.ts"], testTimeout: 20_000 } });
