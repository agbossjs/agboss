import { describe, expectTypeOf, it } from "vitest";
import type {
  App,
  ExecutionAnomalyMark,
  ExecutionFeedbackEntry,
  ExecutionFeedbackRequest,
  ExecutionHistoryRecord,
  ExecutionHistoryRepository,
  ExecutionHistoryStatus,
  Page,
  TenantContextBranded,
} from "../../src/index.js";
import type { ExecutionHistorySearch } from "../../src/infrastructure/execution-history-search.js";

/**
 * #1030: the history's keyset `query`, `appendFeedback`, the `feedback` and `anomalies` of a record,
 * the `Running` status and `app.recordFeedback` — and the two finders and their query types the
 * keyset replaced.
 */

declare const plain: App<TenantContextBranded<false>>;
declare const tenanted: App<TenantContextBranded<true>>;

describe("#1030: the history's contract", () => {
  it("query takes a search and gives a page of records; appendFeedback gives whether it appended", () => {
    type Repository = ExecutionHistoryRepository;
    expectTypeOf<Repository["query"]>().parameters.toEqualTypeOf<
      [search: ExecutionHistorySearch]
    >();
    expectTypeOf<Repository["query"]>().returns.toEqualTypeOf<
      Promise<Page<ExecutionHistoryRecord>>
    >();
    expectTypeOf<Repository["appendFeedback"]>().returns.toEqualTypeOf<Promise<boolean>>();
    expectTypeOf<Repository["deleteRunning"]>().returns.toEqualTypeOf<Promise<boolean>>();
    expectTypeOf<ExecutionHistorySearch["status"]>().toEqualTypeOf<
      readonly ExecutionHistoryStatus[] | undefined
    >();
  });

  it("a record carries its feedback and its anomaly marks; Running is a status", () => {
    expectTypeOf<ExecutionHistoryRecord["feedback"]>().toEqualTypeOf<
      readonly ExecutionFeedbackEntry[]
    >();
    expectTypeOf<ExecutionHistoryRecord["anomalies"]>().toEqualTypeOf<
      readonly ExecutionAnomalyMark[]
    >();
    expectTypeOf<ExecutionHistoryStatus.Running>().toExtend<ExecutionHistoryStatus>();
  });

  it("the finders the keyset replaced are gone", () => {
    // @ts-expect-error — replaced by query
    type Removed = ExecutionHistoryRepository["findAllByStartedAtBetween"];
    // @ts-expect-error — replaced by query
    type RemovedForATenant = ExecutionHistoryRepository["findAllByTenantIdAndStartedAtBetween"];
    expectTypeOf<[Removed, RemovedForATenant]>().not.toBeNever();
  });
});

describe("#1030: app.recordFeedback", () => {
  it("names its tenant when the application declares a tenantContext, may omit it otherwise", () => {
    void plain.recordFeedback({ executionId: "e", score: 1, kind: "thumbs" });
    void plain.recordFeedback({ tenantId: "acme", executionId: "e", score: 1, kind: "thumbs" });
    // @ts-expect-error — the application declares a tenantContext: name the tenant
    void tenanted.recordFeedback({ executionId: "e", score: 1, kind: "thumbs" });
    void tenanted.recordFeedback({
      tenantId: "acme",
      executionId: "e",
      score: -1,
      kind: "operator",
      tags: ["slow"],
      comment: "late",
      outcome: "escalated",
    });
    expectTypeOf<typeof plain.recordFeedback>().returns.toEqualTypeOf<Promise<boolean>>();
    expectTypeOf<ExecutionFeedbackRequest["score"]>().toEqualTypeOf<number>();
  });

  it("a request without a score or a kind does not compile", () => {
    // @ts-expect-error — a score is required
    void plain.recordFeedback({ executionId: "e", kind: "thumbs" });
    // @ts-expect-error — a kind is required
    void plain.recordFeedback({ executionId: "e", score: 1 });
  });
});
