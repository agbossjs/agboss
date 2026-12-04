import { describe, expectTypeOf, it } from "vitest";
import type {
  ExecutionAnomalyMark,
  ExecutionHistoryRecord,
  ExecutionHistoryRepository,
} from "../../src/index.js";
import type { TraceScore, TraceScoresSummary } from "../../src/eval/score/score-types.js";
import type { MiningReport } from "../../src/eval/mine/mine-types.js";

/**
 * #865: `markAnomaly` and `compactPayloadsBefore` on the history's contract, the `payloadCompacted`
 * marker of a record, and what `eval score-traces` and `eval mine-traces` report of them.
 */

describe("#865: the history's anomaly mark and payload compaction", () => {
  it("markAnomaly takes a tenant, an execution and a mark and gives whether the record was there", () => {
    type Repository = ExecutionHistoryRepository;
    expectTypeOf<Repository["markAnomaly"]>().parameters.toEqualTypeOf<
      [tenantId: string, executionId: string, mark: ExecutionAnomalyMark]
    >();
    expectTypeOf<Repository["markAnomaly"]>().returns.toEqualTypeOf<Promise<boolean>>();
  });

  it("compactPayloadsBefore takes a cutoff and gives how many records it compacted", () => {
    type Repository = ExecutionHistoryRepository;
    expectTypeOf<Repository["compactPayloadsBefore"]>().parameters.toEqualTypeOf<[cutoff: Date]>();
    expectTypeOf<Repository["compactPayloadsBefore"]>().returns.toEqualTypeOf<Promise<number>>();
  });

  it("a record is marked compacted with the literal true, or not at all", () => {
    expectTypeOf<ExecutionHistoryRecord["payloadCompacted"]>().toEqualTypeOf<true | undefined>();
  });

  it("a score says whether the execution passed, or undefined when no check ran; a summary counts the skipped", () => {
    expectTypeOf<TraceScore["passed"]>().toEqualTypeOf<boolean | undefined>();
    expectTypeOf<TraceScoresSummary["skipped"]>().toEqualTypeOf<{
      readonly payloadCompacted: number;
      readonly noSuite: number;
    }>();
    expectTypeOf<MiningReport["skippedCompacted"]>().toEqualTypeOf<number>();
  });
});
