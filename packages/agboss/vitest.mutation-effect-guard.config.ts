import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the effect guard (#1459, ADR-0041, shard `effect-guard` of `stryker.config.mjs`): the
 * scope stack and the per-service proxy that refuse a call before the service runs — each cell of the matrix of
 * a scope and an effect, pinned on the guard's own functions and through the step runner. One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/effect-guard.test.ts",
      "tests/app/effect-guard-app.test.ts",
      "tests/app/effect-guard-pins.test.ts",
      "tests/app/dry-run-guard.test.ts",
      "tests/app/effect-guard-boundaries.test.ts",
    ],
  },
});
