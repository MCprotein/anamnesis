import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["cli/src/**/*.test.ts"],
    reporters: ["default"],
    setupFiles: ["./vitest.setup.ts"],
    // comment: tests that start many processes took up to 3 times longer on a busy Mac (46 s instead of 16 s).
    testTimeout: 90_000,
  },
});
