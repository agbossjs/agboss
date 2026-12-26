import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a dry run (#1620, ADR-0046, shard `dry-run` of `stryker.config.mjs`): the seam list
 * that fails closed, what each seam answers (mocks, `simulate()`, the `Idempotency` callbacks, a synthesized
 * output), the pause policy and the overlay stores. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/dry-run-isolation.test.ts",
      "tests/app/dry-run-resolution.test.ts",
      "tests/app/dry-run-seams.test.ts",
      "tests/app/dry-run-dto.test.ts",
      "tests/app/dry-run-stores.test.ts",
      "tests/app/dry-run-tier.test.ts",
      "tests/app/store-call-bound-dry-run.test.ts",
      "tests/app/dry-run-guard.test.ts",
      "tests/app/dry-run-scope.test.ts",
      "tests/app/dry-run-service.test.ts",
      "tests/app/dry-run-step.test.ts",
      "tests/app/dry-run-misc.test.ts",
      "tests/app/dry-run-record-stores.test.ts",
      "tests/app/dry-run-step-parts.test.ts",
      "tests/app/dry-run-synthesis.test.ts",
      "tests/app/dry-run-replay-edges.test.ts",
    ],
  },
});
