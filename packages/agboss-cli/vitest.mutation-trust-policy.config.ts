import { defineConfig } from "vitest/config";

/** `@agboss/core/<entry>` → the framework's source, as `vitest.config.ts` has it. */
const framework = new URL("../agboss/src/", import.meta.url).pathname;
const fixtures = new URL("../agboss/tests/flow/fixtures/", import.meta.url).pathname;

/**
 * The tests Stryker runs on the policy area, the identities, SSH signing and the trust store (#1485, shard `trust-policy` of `stryker-shards.mjs`).
 */
export default defineConfig({
  resolve: {
    alias: [
      { find: /^@agboss\/fixtures\/(.*)$/, replacement: `${fixtures}$1` },
      { find: /^@agboss\/core$/, replacement: `${framework}index.ts` },
      { find: /^@agboss\/core\/testing\/setup$/, replacement: `${framework}testing/setup.ts` },
      { find: /^@agboss\/core\/internal$/, replacement: `${framework}internal.ts` },
      { find: /^@agboss\/core\/([\w-]+)$/, replacement: `${framework}$1/index.ts` },
    ],
  },
  test: {
    include: [
      "tests/eval/{project-policy*,runtime-identity*,source-context,ssh-sign*,judge-gate-*,judge-fixtures-*,node-digest-*,policy-*,trust-store-*,signers-*,affected-trigger}.test.ts",
      "tests/cli/{gates-policy*,gate-pr*,pr-checkout-edges,node-config-hash,review-list*,signers*,project-env}.test.ts",
      "tests/acc-attack-cli.test.ts",
      "tests/acc2-attack-cli.test.ts",
    ],
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 30_000,
    hookTimeout: 30_000,
    expect: { requireAssertions: true },
    setupFiles: [
      `${framework}testing/setup.ts`,
      new URL("../agboss/tests/setup/private-tmpdir.ts", import.meta.url).pathname,
      new URL("./tests/isolate-config.ts", import.meta.url).pathname,
    ],
  },
});
