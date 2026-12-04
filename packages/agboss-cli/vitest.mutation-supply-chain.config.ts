import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the supply-chain verification (#1485, `stryker.supply-chain.config.mjs`): the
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
    testTimeout: 30_000,
    expect: { requireAssertions: true },
  },
});
