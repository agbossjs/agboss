import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on shard `control-plane` (split in #1609): auth, RBAC, OIDC, JWS, JWKS, admission, audit,
 * listener, and wire helpers. One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/http/control-plane/{admission-units,auth-result,bearer-auth,bearer-header,change-application,change-audit,change-guards,change-late,change-masks,change-outcome,erase-selection,experiments-routes,experiments-routes-change,experiments-routes-stores,http-helpers-units,jwks-cache,jws,listener-actor-key,listener-admission,listener-change,listener-erase,listener-read,listener-sse,listener-target,ndjson,oidc-claims,oidc-jwt,pause-assigned,pause-caller,rbac,records-not-kept,reflection-routes,routes-schedules}.test.ts",
    ],
  },
});
