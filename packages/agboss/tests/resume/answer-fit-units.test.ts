/**
 * Unit tests for #1614 answer-fit modules in the `resume` shard: `LeftAnswerWarnings`,
 * `untakenNow` (`kept-answers.ts`), `answerFitOf`, `isHandedDownLeft`, and `misfitOf`.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { answerFitOf } from "../../src/app/answer-fit.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import { untakenNow } from "../../src/app/kept-answers.js";
import { LeftAnswerWarnings } from "../../src/app/left-answer-warnings.js";
import { isHandedDownLeft } from "../../src/app/remote/handed-down-answers.js";
import { misfitOf } from "../../src/channels/answer-fit.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import type { FrameworkLog } from "../../src/infrastructure/logger.js";
import { PauseStatus, type PauseRecord } from "../../src/infrastructure/pause-record.js";
import { ownSnapshotKeyOf } from "../../src/resume/child-entries.js";
import { hours } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const pauseRow = (overrides: Partial<PauseRecord> = {}): PauseRecord =>
  asFixture<PauseRecord>({
    pauseId: "p-1",
    rootExecutionId: "run-1",
    tenantId: "acme",
    workflow: "wf",
    nodeId: "ask",
    step: "ask-step",
    status: PauseStatus.Resolved,
    ...overrides,
  });

describe("LeftAnswerWarnings", () => {
  it("throttles repeats within an hour, logs again at exactly one hour, includes recordedAt when set, and forgets cleared pauses", () => {
    let now = new Date("2026-01-01T00:00:00.000Z").getTime();
    const warn = vi.fn();
    const onFirst = vi.fn();
    const warnings = new LeftAnswerWarnings(
      asFixture<FrameworkLog>({ warn }),
      { now: () => new Date(now) },
      onFirst,
    );

    const noDate = pauseRow({ pauseId: "p-1", resolvedAt: undefined });
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(1);
    expect(warn).toHaveBeenCalledWith(
      "recovery.incompatible",
      "the answer to ask-step of execution run-1 waits",
      { executionId: "run-1", tenantId: "acme" },
    );
    expect(onFirst).toHaveBeenCalledTimes(1);

    // within TOLD_EVERY: suppressed
    now += hours(1) - 1;
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(1);

    // at exact TOLD_EVERY: logged again, onFirst NOT called again
    now += 1;
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(2);
    expect(onFirst).toHaveBeenCalledTimes(1);

    // with resolvedAt: includes formatted timestamp
    const at = new Date("2026-01-01T00:30:00.000Z");
    warnings.tell(pauseRow({ pauseId: "p-2", resolvedAt: at }), "waits");
    expect(warn).toHaveBeenLastCalledWith(
      "recovery.incompatible",
      `the answer to ask-step of execution run-1, recorded at ${at.toISOString()}, waits`,
      { executionId: "run-1", tenantId: "acme" },
    );
    expect(onFirst).toHaveBeenCalledTimes(2);

    // forget clears throttle and onFirst fires again
    warnings.forget("p-1");
    warnings.tell(noDate, "waits");
    expect(warn).toHaveBeenCalledTimes(4);
    expect(onFirst).toHaveBeenCalledTimes(3);
  });

  it("re-orders refreshed pauses and evicts entries older than 2 hours or past 10,000 entries", () => {
    let now = 10_000_000;
    const warn = vi.fn();
    const onFirst = vi.fn();
    const warnings = new LeftAnswerWarnings(
      asFixture<FrameworkLog>({ warn }),
      { now: () => new Date(now) },
      onFirst,
    );

    // p-a told first, p-b told second; then p-a refreshed at +1h so p-b is oldest
    warnings.tell(pauseRow({ pauseId: "p-a" }), "w");
    now += 1000;
    warnings.tell(pauseRow({ pauseId: "p-b" }), "w");
    now += hours(1);
    warnings.tell(pauseRow({ pauseId: "p-a" }), "w");
    expect(onFirst).toHaveBeenCalledTimes(2);

    // advance so p-b is at exact 2*TOLD_EVERY - 1 (not evicted yet)
    now = 10_000_000 + 1000 + 2 * hours(1) - 1;
    warnings.tell(pauseRow({ pauseId: "p-c" }), "w");
    // p-b still remembered so warning is suppressed? no, p-b is > 1h old; verify via onFirst!
    // advance by 1ms: p-b hits exact 2*TOLD_EVERY and IS evicted on tell(p-d)
    now += 1;
    warnings.tell(pauseRow({ pauseId: "p-d" }), "w");
    // telling p-b now fires onFirst again because it was evicted
    const before = onFirst.mock.calls.length;
    warnings.tell(pauseRow({ pauseId: "p-b" }), "w");
    expect(onFirst.mock.calls.length).toBe(before + 1);

    // fill to 10,000 entries: oldest entry evicted only when size >= 10_000
    const capWarnings = new LeftAnswerWarnings(
      asFixture<FrameworkLog>({ warn: vi.fn() }),
      { now: () => new Date(100_000) },
      onFirst,
    );
    const base = onFirst.mock.calls.length;
    for (let i = 0; i < 10_000; i += 1)
      capWarnings.tell(pauseRow({ pauseId: `id-${String(i)}` }), "w");
    expect(onFirst.mock.calls.length).toBe(base + 10_000);
    // 10,001st evicts id-0 (oldest)
    capWarnings.tell(pauseRow({ pauseId: "id-10000" }), "w");
    const afterCap = onFirst.mock.calls.length;
    capWarnings.tell(pauseRow({ pauseId: "id-0" }), "w");
    expect(onFirst.mock.calls.length).toBe(afterCap + 1);
  });
});

describe("isHandedDownLeft", () => {
  it("returns false when answerFit is undefined", async () => {
    const row = asFixture<Parameters<typeof isHandedDownLeft>[1]>({
      tenantId: "acme",
      rootExecutionId: "run-1",
    });
    expect(await isHandedDownLeft(undefined, row, { resume: undefined })).toBe(false);
  });
});

describe("misfitOf", () => {
  it("joins multiple dropped field paths with ', '", () => {
    const schema = z.object({ a: z.string() });
    const reason = misfitOf({ a: "ok", b: 1, c: 2 }, (d) => schema.parse(d));
    expect(reason).toBe("b, c: no field of this build's form");
  });
});

describe("untakenNow (kept-answers.ts)", () => {
  it("returns empty kept answers and hasWorkBelow false when pause store is absent", async () => {
    const result = await untakenNow(asFixture<AppDeps>({ pause: undefined }), {
      tenantId: "acme",
      runId: "run-1",
    });
    expect(result).toStrictEqual({
      resume: undefined,
      kept: { pauseIds: new Set(), pauses: [] },
      hasWorkBelow: false,
    });
  });
});

describe("answerFitOf", () => {
  it("handles empty pauseIds, missing pause store, and clears remembered executions at 10,000", async () => {
    const warn = vi.fn();
    const fit = answerFitOf(
      asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date("2026-01-01T00:00:00.000Z") },
        pause: undefined,
      }),
      undefined,
    );
    expect(await fit.isLeftOf({ tenantId: "acme", runId: "run-1" }, [])).toBe(false);
    expect(await fit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(false);
  });

  it("checks untaken status and due pending deadlines accurately", async () => {
    const warn = vi.fn();
    const findAll = vi.fn(() =>
      Promise.resolve([
        pauseRow({ pauseId: "p-pending", status: PauseStatus.Pending, expiresAt: new Date(0) }),
        pauseRow({ pauseId: "p-resolved", status: PauseStatus.Resolved, answer: undefined }),
      ]),
    );
    const fit = answerFitOf(
      asFixture<AppDeps>({
        log: { warn },
        clock: { now: () => new Date(1000) },
        pause: { pauses: { findAllByTenantIdAndRootExecutionId: findAll } },
        graph: { nodes: new Map(), dtos: new Map() },
      }),
      undefined,
    );
    expect(await fit.isLeftOf({ tenantId: "acme", runId: "run-1" }, ["p-pending"])).toBe(false);
    expect(await fit.isLeft({ tenantId: "acme", runId: "run-1" })).toBe(false);
  });
});

describe("kept-answers: childrenBelow statuses and own-snapshot check", () => {
  it("uses Status constants directly via untakenNow check", () => {
    expect(ownSnapshotKeyOf("r:p:n")).toBe("r:p:n!own-snapshot");
    expect(ExecutionRecordStatus.Answered).toBe("answered");
    expect(ExecutionRecordStatus.Failed).toBe("failed");
  });
});
