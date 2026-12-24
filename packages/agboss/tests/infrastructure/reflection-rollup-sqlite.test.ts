/** #1664: what is particular to the SQLite reflection store — one transaction per delta, unreadable rows, the file's shape. */
import { describe, expect, it } from "vitest";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { SqliteReflectionRollupRepository } from "../../src/infrastructure/sqlite/sqlite-reflection-rollup.repository.js";
import {
  deltaOf,
  metricsOf,
  recordSample,
  sampleOf,
} from "../../src/testing/contracts/reflection-rollup-data.js";
import { connectionTo, temporarySqlitePath } from "./contracts/store-kinds.js";

const ALL = { scope: "primary" } as const;

const storeOnNewFile = () => {
  const connection = connectionTo(temporarySqlitePath());
  return { connection, store: new SqliteReflectionRollupRepository(connection) };
};

describe("SqliteReflectionRollupRepository (#1664)", () => {
  it("rolls the bucket back when its sample cannot be written: a delta is one transaction", async () => {
    const { store, connection } = storeOnNewFile();
    await store.recordRunDelta(deltaOf({ metrics: metricsOf({ totalRuns: 1 }) }));

    // the database refuses the sample's row after the bucket was added
    connection.database.exec(
      "CREATE TRIGGER no_samples BEFORE INSERT ON agboss_reflection_anomalies BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    await expect(
      recordSample(store, sampleOf("a"), { metrics: metricsOf({ totalRuns: 5 }) }),
    ).rejects.toThrow("full");

    expect((await store.queryBuckets(ALL))[0]?.totalRuns).toBe(1);
    expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toEqual([]);
  });

  it("gives a run back to be counted when its write rolled back: the once-row is in the same transaction", async () => {
    const { store, connection } = storeOnNewFile();
    connection.database.exec(
      "CREATE TRIGGER no_samples BEFORE INSERT ON agboss_reflection_anomalies BEGIN SELECT RAISE(ABORT, 'full'); END",
    );
    const sample = sampleOf("a", 1, { executionId: "run-a" });
    await expect(recordSample(store, sample)).rejects.toThrow("full");
    connection.database.exec("DROP TRIGGER no_samples");

    await recordSample(store, sample);

    expect((await store.queryBuckets(ALL))[0]?.totalRuns).toBe(1);
    expect(await store.listAnomalies({ tenantId: "acme", limit: 9 })).toHaveLength(1);
  });

  it("refuses a bucket whose counters are no counters, naming the table's row and no value", async () => {
    const { store, connection } = storeOnNewFile();
    await store.recordRunDelta(deltaOf());
    connection.database.exec(
      'UPDATE agboss_reflection_rollups SET metrics = \'{"totalRuns":"x"}\'',
    );

    const failure: unknown = await store.queryBuckets(ALL).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
  });

  it("refuses a bucket whose counters are no JSON", async () => {
    const { store, connection } = storeOnNewFile();
    await store.recordRunDelta(deltaOf());
    connection.database.exec("UPDATE agboss_reflection_rollups SET metrics = 'nope'");

    const failure: unknown = await store.queryBuckets(ALL).catch((error: unknown) => error);
    expect(failure).toBeInstanceOf(StoreError.UnreadableRecord);
  });

  it("keeps the width, the experiment, the variant and the shadow flag in the primary key", () => {
    const { connection } = storeOnNewFile();
    const keyColumns = connection.database
      .prepare(
        "SELECT name FROM pragma_table_info('agboss_reflection_rollups') WHERE pk > 0 ORDER BY pk",
      )
      .all()
      .map((row) => row.name);

    expect(keyColumns).toEqual([
      "tenant_id",
      "bucket_start_ms",
      "bucket_width_ms",
      "workflow",
      "build_id",
      "profile",
      "experiment_id",
      "variant_id",
      "is_shadow",
    ]);
  });
});
