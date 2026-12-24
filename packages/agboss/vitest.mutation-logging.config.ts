import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the structured log (#1610, shard `logging` of `stryker.config.mjs`): the
 * pipeline that stamps, masks and orders an entry, the step logger and the pipeline's fail-closed masks, the
 * JSON line and its dialects, the OpenTelemetry bridge and its lifecycle, and the injected `Logger`'s view.
 * One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/logging/json-logger.test.ts",
      "tests/logging/log-pipeline.test.ts",
      "tests/logging/step-logger-pii.test.ts",
      "tests/logging/otel-logger-bridge.test.ts",
      "tests/logging/masked-logger.test.ts",
      "tests/logging/stuck-detector.test.ts",
      "tests/logging/log-mutants.test.ts",
      // #1763: what hides a step's sensitive fields and values in its entries
      "tests/app/sensitive-values-told.test.ts",
      "tests/logging/log-trace.test.ts",
      // the bound a project detector runs under (#1685): `detector-timeout.ts` is in this shard
      "tests/pii/detector-bounds-1685.test.ts",
    ],
  },
});
