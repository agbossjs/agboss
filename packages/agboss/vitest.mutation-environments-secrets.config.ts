import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the secrets a cloud store rotates (#1619, shard `environments-secrets` of `stryker.config.mjs`).
 * One process, no nested vitest and no pods.
 */
export default defineConfig({
  test: {
    // a hang of an async test is vitest's to end (the mutant is then Killed), never Stryker's Timeout (#1367)
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/environments/secret.test.ts",
      "tests/environments/secret-*.test.ts",
      "tests/environments/cloud-secrets.test.ts",
      "tests/environments/cloud-secrets-app.test.ts",
      "tests/storage/iam-and-secret-rules.test.ts",
      "tests/storage/secret-shared-spellings.test.ts",
      "tests/storage/storage-secret-shared.test.ts",
      "tests/pii/sealing-key-line-end.test.ts",
    ],
    exclude: [],
  },
});
