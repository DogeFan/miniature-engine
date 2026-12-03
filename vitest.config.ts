import { defineConfig } from "vitest/config";

export default defineConfig({ root: ".", test: { include: ["test/**/*.test.ts"], testTimeout: 20_000, env: { ALLOW_PRIVATE_HOSTS: "1" } } });
