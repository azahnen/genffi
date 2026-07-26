import { defineConfig } from "vitest/config";

export default defineConfig({
  test: {
    include: ["src/**/__tests__/**/*.test.ts"],
    // Most tests build a real `ts.Program` from a fixture, which the v8 coverage
    // instrumentation slows by roughly an order of magnitude — enough that
    // `test:coverage` (what CI runs) blew the 5s default while plain `test` passed.
    testTimeout: 60_000,
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      exclude: ["src/**/__tests__/**"],
    },
  },
});
