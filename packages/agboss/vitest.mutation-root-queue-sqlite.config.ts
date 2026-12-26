import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `root-queue-sqlite` (split from `root-queue`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/enqueue-checks.test.ts",
      "tests/app/enqueue-key-rotation.test.ts",
      "tests/app/execution-roles.test.ts",
      "tests/app/ingress-controls.test.ts",
      "tests/app/root-worker-start-failed.test.ts",
      "tests/app/takeover-payload.test.ts",
      "tests/app/takeover-unbegun.test.ts",
      "tests/infrastructure/erased-trees-finished.test.ts",
      "tests/infrastructure/root-queue-erasure.test.ts",
      "tests/infrastructure/store-conformance.sqlite.test.ts",
      "tests/infrastructure/tree-data-probe-contract.test.ts",
    ],
  },
});
