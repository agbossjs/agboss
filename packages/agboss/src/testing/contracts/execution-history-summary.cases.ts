import { expect } from "vitest";
import type { ExecutionHistoryRepository } from "../../infrastructure/execution-history.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { recordOf } from "./execution-history-data.js";

type Instances = ContractInstances<ExecutionHistoryRepository>;

/** After every record of `recordOf` ended (09:00:05). */
const AFTER = new Date("2026-01-05T12:00:00.000Z");

/** The tree summary of a record (#1550): kept as saved, and by a payload compaction. */
export const HISTORY_SUMMARY_CASES: readonly ContractCase<ExecutionHistoryRepository>[] = [
  {
    name: "a record's treeSummary (#1550) is kept, as saved, by the store and by a payload compaction",
    run: async ({ first, second }: Instances): Promise<void> => {
      const treeSummary = {
        totalUsd: 0.25,
        outputTokens: 40,
        totalTokens: 100,
        activeDurationMs: 4_000,
        wallDurationMs: 3_604_000,
        pauseWaitMs: 3_600_000,
        buildId: "build-1",
        snapshotHash: "snapshot-1",
        profile: "prod+economy",
      };
      await first.save(recordOf("ts1", { treeSummary }));
      await first.save(recordOf("ts2"));

      expect((await second.findByTenantIdAndExecutionId("acme", "ts1"))?.treeSummary).toEqual(
        treeSummary,
      );
      expect(await second.compactPayloadsBefore(AFTER)).toBeGreaterThanOrEqual(2);

      const compacted = await first.findByTenantIdAndExecutionId("acme", "ts1");
      expect(compacted?.payloadCompacted).toBe(true);
      expect(compacted?.treeSummary).toEqual(treeSummary);
      // a record saved without one has none: nothing is made up for it
      expect(
        (await first.findByTenantIdAndExecutionId("acme", "ts2"))?.treeSummary,
      ).toBeUndefined();
    },
  },
];
