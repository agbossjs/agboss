// The mutation shard of the store migrations (#1617), apart from stryker-ranges.mjs, which holds the file-size limit.
/**
 * The `storage-migrations` shard (#1617, ADR-0044): the stamp of a SQLite file with its `min_reader_version` — which
 * newer file a build opens as it is and which it refuses — and the standing of it. A refusal that does not come, or a file
 * opened that a build cannot read, is a rolling update that corrupts what an older build wrote: no mutant lives.
 */
export function storageMigrationsShard() {
  return {
    configFile: "vitest.mutation-storage-migrations.config.ts",
    mutate: [
      "src/infrastructure/sqlite/sqlite-schema-version.ts",
      "src/storage/sqlite-schema-standing.ts",
      "src/storage/sqlite-migrate.ts",
      "src/infrastructure/sqlite/sqlite-lease-wait.ts",
      "src/infrastructure/sqlite/sqlite-old-leases.ts",
    ],
  };
}
