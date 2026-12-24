import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the remote control plane's authentication and RBAC (#1626, shard `control-plane` of `stryker.config.mjs`): the capability lattice, the principal's admission, the OIDC verifier over a loopback JWKS endpoint, the static bearer. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: ["tests/http/control-plane/*.test.ts", "tests/core/made-change.test.ts"],
  },
});
