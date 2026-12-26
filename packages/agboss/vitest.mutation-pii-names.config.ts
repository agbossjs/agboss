import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `pii-names` (split from `pii`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/outbound-call-masks.test.ts",
      "tests/application/pii-secret-durable.test.ts",
      "tests/application/sealed-infrastructure.test.ts",
      "tests/dto/observability-summary-corners.test.ts",
      "tests/dto/observability-summary.test.ts",
      "tests/logging/framework-lines.test.ts",
      "tests/pii/a2a-call-mask.test.ts",
      "tests/pii/chain-deps.test.ts",
      "tests/pii/chain-files-hash.test.ts",
      "tests/pii/chain-policy-resume.test.ts",
      "tests/pii/detector-bounds-1685.test.ts",
      "tests/pii/final-output-sensitive.test.ts",
      "tests/pii/held-input.test.ts",
      "tests/pii/hidden-on-failure.test.ts",
      "tests/pii/known-values.test.ts",
      "tests/pii/mutation-1356-final-output-mask.test.ts",
      "tests/pii/observed-context-values.test.ts",
      "tests/pii/pii-secret.test.ts",
      "tests/pii/placed-secret.property.test.ts",
      "tests/pii/sensitive-names.test.ts",
      "tests/pii/spoken-names.test.ts",
      "tests/pii/start-input-sensitive.test.ts",
      "tests/pii/trace-policies.test.ts",
      "tests/pii/tree-rules.test.ts",
    ],
  },
});
