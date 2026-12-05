import { describe, it } from "vitest";
import { TurnStoreRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { executionRecordBuildDriftCases } from "../../src/testing/contracts/execution-record-build-drift.cases.js";
import { executionRecordBuildStampCases } from "../../src/testing/contracts/execution-record-build-stamps.cases.js";
import { executionRecordBuildCases } from "../../src/testing/contracts/execution-record-builds.cases.js";
import { createSqliteTurnStore } from "../../src/turns/index.js";

/**
 * The build store's contract cases (#1465), run straight on the Turn store the in-memory and SQLite records are built
 * on — the same cases the published suite runs on every store (`storeConformance`), here without the nested runner,
 * so the mutation shard of the resume reads them (each case asserts inside).
 */
describe("#1465 the build store", () => {
  for (const one of [
    ...executionRecordBuildCases().cases,
    ...executionRecordBuildDriftCases().cases,
    ...executionRecordBuildStampCases().cases,
  ]) {
    it(one.name, async () => {
      const clock = new VirtualClock();
      const repository = new TurnStoreRecordRepository(
        createSqliteTurnStore(":memory:", () => clock.now()),
      );

      await one.run({ clock, first: repository, second: repository });
    });
  }
});
