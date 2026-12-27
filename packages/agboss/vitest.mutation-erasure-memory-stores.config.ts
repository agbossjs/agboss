import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `erasure-memory-stores` (split from `erasure`). One process, no sockets.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/erase-*.test.ts",
      "tests/app/fork/live-fork-corners.test.ts",
      "tests/app/{enqueue-erasure,ingress-controls}.test.ts",
      "tests/execution-stream/stream-erasure-by-root.test.ts",
      "tests/experiments/app-experiments.test.ts",
      "tests/experiments/experiment-erasure.in-memory.test.ts",
      "tests/infrastructure/actor-*.test.ts",
      "tests/infrastructure/data-map.test.ts",
      "tests/infrastructure/ended-tree-contract.test.ts",
      "tests/infrastructure/ended-tree-gc.test.ts",
      "tests/infrastructure/erase*.test.ts",
      "tests/infrastructure/erasure-*.test.ts",
      "tests/infrastructure/fence-gc-units.test.ts",
      "tests/infrastructure/outbound-call-actors.test.ts",
      "tests/infrastructure/outbound-call-erased-undo.test.ts",
      "tests/infrastructure/pause-actors-in-memory.test.ts",
      "tests/infrastructure/reflection-erasure-late.test.ts",
      "tests/infrastructure/reflection-erasure.test.ts",
      "tests/infrastructure/root-queue-erasure.test.ts",
      "tests/infrastructure/split-queue-further.test.ts",
      "tests/infrastructure/sqlite/sqlite-pause-actors-deref-units.test.ts",
      "tests/infrastructure/sqlite/sqlite-tree-probe.test.ts",
      "tests/infrastructure/sqlite/sqlite-write-lock-wait.test.ts",
      "tests/infrastructure/steer-fence-stores.test.ts",
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      "tests/infrastructure/turn-store-erase.test.ts",
      "tests/pii/key-hierarchy.test.ts",
      "tests/rag/erase-rag*.test.ts",
      "tests/resume/build-commands.test.ts",
      "tests/run/new-run-id.test.ts",
    ],
  },
});
