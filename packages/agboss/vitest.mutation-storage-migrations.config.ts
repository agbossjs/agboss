import { defineConfig } from "vitest/config";

/**
 * The tests Stryker runs on the schema stamp of a SQLite file and its report (#1617, shard `storage-migrations` of
 * `stryker.config.mjs`): the stamp and its `min_reader_version`, the open of a newer or an older file, and what the
 * driver reports of them. One process, no pods.
 */
export default defineConfig({
  test: {
    testTimeout: 20_000,
    hookTimeout: 20_000,
    expect: { requireAssertions: true },
    setupFiles: ["./src/testing/setup.ts", "./tests/setup/private-tmpdir.ts"],
    include: [
      "tests/infrastructure/sqlite/{sqlite-schema-version,sqlite-schema-migration,sqlite-schema-min-reader,sqlite-schema-report,sqlite-schema-stamp,sqlite-schema-standing,sqlite-013-stop-required,sqlite-released-013-file}.test.ts",
      "tests/storage/storage-schema.test.ts",
    ],
  },
});
