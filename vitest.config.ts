import { defineConfig } from "vitest/config";

// Unit tests: no network, no Docker, no Azure Functions host. The audit service is a fake that is held to
// contracts/audit.openapi.yaml (tests/support/fake-audit.ts).
export default defineConfig({
  test: {
    include: ["tests/**/*.test.ts"],
    exclude: ["node_modules/**"],
    // A busy machine may be slow; only a test that hangs takes this long.
    testTimeout: 20_000,
    reporters: ["default", "junit"],
    outputFile: { junit: "reports/junit.xml" },
    coverage: {
      provider: "v8",
      include: ["src/**/*.ts"],
      // The registration is one app.http call that only a running host can execute.
      exclude: ["src/functions/**"],
      reporter: ["text", "lcov", "json-summary"],
      reportsDirectory: "coverage",
      thresholds: { lines: 80, functions: 80, statements: 80, branches: 80 },
    },
  },
});
