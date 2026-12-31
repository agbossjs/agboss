import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on a provider's mode, the health check's timers, the storage assembly and the tenant gate (#1356, shard `assembly-infra` of `stryker.config.mjs`). One process, no pods.
 * Many mutants are static, and each of those runs every test file here: only the files that kill a mutant of the shard are
 * listed. With all the assembly's tests (about 200 files) a cold run took more than the 4 h of its CI job (#1609).
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/app/tenant-required.test.ts",
      "tests/application/{contexts,execution-feedback,execution-history,history-ttl-earlier-rows,history-ttl,in-memory-queue-warnings,isolated-worker-rules,key-fields,mutation-1356-assembly-infra-execution-listing,mutation-1356-assembly-infra-isolated-health,mutation-1356-assembly-infra-tenant-gate,mutation-1356-assembly-rules-providers,start-log,unknown-option-families}.test.ts",
      "tests/config/workflow-limits-shelf.test.ts",
      "tests/health/{health-rules-direct,rules}.test.ts",
      "tests/models/{cost,mutation-1356-assembly-infra-provider-fallback,provider-embeddings-fallback,provider-identity,provider-price-invalid,provider-rules-cascade,provider-rules-direct}.test.ts",
      "tests/storage/{mutation-1356-assembly-infra-storage,object-driver-rules,storage-application,storage-iam-rules,storage-schema}.test.ts",
      "tests/units/timer-caps.test.ts",
    ],
  },
});
