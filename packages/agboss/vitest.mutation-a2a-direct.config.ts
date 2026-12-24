import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the direct A2A replies (#860, shard `a2a-direct` of
 * `stryker.config.mjs`): the server's direct-reply path over its JSON-RPC binding and the official
 * SDK client, the store contract in memory and on SQLite, the sweep, the assembly rules, the run no
 * recovery continues, the client of a direct skill, the TCK's scenario; #900's decision scan. One
 * process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      // #1689: the GC of fence rows — the probes, a collected tree's marks and the holder of a key
      "tests/infrastructure/tree-data-probe-contract.test.ts",
      // #1166: a stored text that is no JSON is the coded unreadable refusal, at every site
      "tests/infrastructure/sqlite/stored-not-json-sites.test.ts",
      "tests/infrastructure/sqlite/stored-wrong-json-sites.test.ts",
      "tests/a2a/direct/*.test.ts",
      "tests/infrastructure/a2a-direct-message.contract.test.ts",
      "tests/infrastructure/a2a-direct-message-units.test.ts",
      "tests/infrastructure/a2a-direct-message-exact.test.ts",
      "tests/app/without-recovery.test.ts",
      "tests/a2a/client/a2a-client-direct.test.ts",
      "tests/a2a/client/a2a-call-peer-units.test.ts",
      "tests/a2a/files/a2a-forged-decision.test.ts",
      "tests/a2a-tck/tck-sut.test.ts",
    ],
  },
});
