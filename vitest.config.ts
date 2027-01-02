import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    passWithNoTests: false,
    testTimeout: 15_000,
    hookTimeout: 15_000,
    // Cap workers: 24 logical CPUs would otherwise spawn 20+ Node workers
    // and exhaust memory on 8 GB machines while Sidecar runs the suite.
    maxWorkers: 4,
  },
});
