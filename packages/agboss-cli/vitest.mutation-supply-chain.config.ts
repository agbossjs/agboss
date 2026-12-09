import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the supply-chain verification (#1485, shard `supply-chain` of `stryker-shards.mjs`): the
 * lockfile readers, the claims, the Sigstore glue and the stage, against the recorded releases of 0.1.1. No
 * network, no process: pure functions and files in a temporary folder.
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@agboss\/core$/, replacement: `${framework}index.ts` },
      { find: /^@agboss\/core\/internal$/, replacement: `${framework}internal.ts` },
      { find: /^@agboss\/core\/([\w-]+)$/, replacement: `${framework}$1/index.ts` },
    ],
  },
  test: {
    include: ["tests/supply-chain/**/*.test.ts"],
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { requireAssertions: true },
    // every test file's own TMPDIR, removed with it (the folder of the framework's tests)
    setupFiles: [new URL("../agboss/tests/setup/private-tmpdir.ts", import.meta.url).pathname],
  },
});
