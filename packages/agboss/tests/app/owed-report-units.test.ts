/**
 * #1850 — unit tests for `OwedReport`: throttling by rows and `REREAD_EVERY`, single in-flight write,
 * `settled()`, missing history/lease/token/aborted guards, deduplication of unchanged JSON, `waitsFor`,
 * and single warning log on failure.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { OwedReport } from "../../src/app/remote/owed-report.js";
import type { SettlingParts } from "../../src/app/remote/children-ahead.js";
import type { ChildrenSettling } from "../../src/flow/runtime/remote/children-settling.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

import { until } from "../helpers/until.js";

const effectsNowOf = vi.hoisted(() => vi.fn());
vi.mock("../../src/app/remote/child-losses.js", () => ({ effectsNowOf }));

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const rowOf = (executionId: string) =>
  asFixture<QueuedChildExecution>({ executionId, tenantId: "acme", rootExecutionId: "root-1" });

function deferred<T>() {
  let resolve!: (value: T) => void;
  const promise = new Promise<T>((res) => {
    resolve = res;
  });
  return { promise, resolve };
}

beforeEach(() => {
  effectsNowOf.mockReset().mockResolvedValue([{ name: "pay", executionId: "c-1" }]);
});

describe("#1850: OwedReport", () => {
  it("throttles repeated reads for the same rows for 10s, re-reads at 10s or when rows change, and skips unchanged payloads", async () => {
    const clock = new VirtualClock(new Date(100_000));
    const recordOwedEffects = vi.fn(() => Promise.resolve());
    const report = new OwedReport(
      asFixture<SettlingParts>({
        clock,
        history: { recordOwedEffects },
        log: { warn: vi.fn() },
      }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        childExecutionId: "child-wait",
        lease: { leaseExecutionId: "root-1", token: 3 },
        signal: new AbortController().signal,
      }),
    );

    report.running([rowOf("c-1")]);
    await until(() => recordOwedEffects.mock.calls.length === 1, "first report written");
    expect(effectsNowOf).toHaveBeenCalledTimes(1);
    expect(recordOwedEffects).toHaveBeenCalledExactlyOnceWith("acme", "root-1", {
      leaseExecutionId: "root-1",
      token: 3,
      waitsFor: "child-wait",
      effects: [{ name: "pay", executionId: "c-1" }],
    });

    // same rows within 9999ms -> skipped; verify next read only fires at 10s
    await clock.advance(seconds(9.999));
    report.running([rowOf("c-1")]);
    expect(effectsNowOf).toHaveBeenCalledTimes(1);

    // at exactly 10s -> re-read, same JSON -> not rewritten
    await clock.advance(seconds(0.001));
    report.running([rowOf("c-1")]);
    await until(() => effectsNowOf.mock.calls.length === 2, "second read at 10s");

    // different rows within 1s -> re-read immediately
    effectsNowOf.mockResolvedValueOnce([{ name: "book", executionId: "c-2" }]);
    report.running([rowOf("c-2")]);
    await until(() => recordOwedEffects.mock.calls.length === 2, "changed rows written");
    expect(effectsNowOf).toHaveBeenCalledTimes(3);
    expect(recordOwedEffects).toHaveBeenCalledTimes(2);

    // settled writes []
    report.settled();
    await until(() => recordOwedEffects.mock.calls.length === 3, "settled report written");
    expect(recordOwedEffects).toHaveBeenLastCalledWith("acme", "root-1", {
      leaseExecutionId: "root-1",
      token: 3,
      waitsFor: "child-wait",
      effects: [],
    });
  });

  it("ignores running() while a write is in flight and resumes once settled", async () => {
    const clock = new VirtualClock(new Date(100_000));
    const gate = deferred<readonly { name: string; executionId: string }[]>();
    effectsNowOf.mockReturnValueOnce(gate.promise);
    const recordOwedEffects = vi.fn(() => Promise.resolve());
    const report = new OwedReport(
      asFixture<SettlingParts>({
        clock,
        history: { recordOwedEffects },
        log: { warn: vi.fn() },
      }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: { leaseExecutionId: "root-1", token: 1 },
        signal: new AbortController().signal,
      }),
    );

    report.running([rowOf("c-1")]);
    await until(() => effectsNowOf.mock.calls.length === 1, "first read started");
    report.running([rowOf("c-2")]);
    expect(effectsNowOf).toHaveBeenCalledTimes(1);

    gate.resolve([{ name: "pay", executionId: "c-1" }]);
    await until(() => recordOwedEffects.mock.calls.length === 1, "first write finished");
    expect(recordOwedEffects).toHaveBeenCalledExactlyOnceWith("acme", "root-1", {
      leaseExecutionId: "root-1",
      token: 1,
      waitsFor: "root-1",
      effects: [{ name: "pay", executionId: "c-1" }],
    });

    effectsNowOf.mockResolvedValueOnce([{ name: "book", executionId: "c-2" }]);
    report.running([rowOf("c-2")]);
    await until(() => recordOwedEffects.mock.calls.length === 2, "second write finished");
    expect(effectsNowOf).toHaveBeenCalledTimes(2);
    expect(recordOwedEffects).toHaveBeenCalledTimes(2);
  });

  it("skips writes when history, lease, or token is missing, or when signal aborts", async () => {
    const clock = new VirtualClock(new Date(100_000));
    const recordOwedEffects = vi.fn(() => Promise.resolve());
    const settled = deferred<undefined>();

    const noHistory = new OwedReport(
      asFixture<SettlingParts>({ clock, history: undefined, log: { warn: vi.fn() } }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: { leaseExecutionId: "root-1", token: 1 },
        signal: new AbortController().signal,
      }),
    );
    noHistory.running([rowOf("c-1")]);

    const noLease = new OwedReport(
      asFixture<SettlingParts>({ clock, history: { recordOwedEffects }, log: { warn: vi.fn() } }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: undefined,
        signal: new AbortController().signal,
      }),
    );
    noLease.running([rowOf("c-1")]);

    const noToken = new OwedReport(
      asFixture<SettlingParts>({ clock, history: { recordOwedEffects }, log: { warn: vi.fn() } }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: { leaseExecutionId: "root-1", token: undefined },
        signal: new AbortController().signal,
      }),
    );
    noToken.running([rowOf("c-1")]);

    const aborted = new AbortController();
    aborted.abort();
    const onAborted = new OwedReport(
      asFixture<SettlingParts>({ clock, history: { recordOwedEffects }, log: { warn: vi.fn() } }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: { leaseExecutionId: "root-1", token: 1 },
        signal: aborted.signal,
      }),
    );
    effectsNowOf.mockImplementationOnce(() => {
      settled.resolve(undefined);
      return Promise.resolve([{ name: "pay", executionId: "c-1" }]);
    });
    onAborted.running([rowOf("c-1")]);
    await settled.promise;

    // run a final writable report to prove all prior guarded writes finished without calling recordOwedEffects
    const finalReport = new OwedReport(
      asFixture<SettlingParts>({ clock, history: { recordOwedEffects }, log: { warn: vi.fn() } }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: { leaseExecutionId: "root-1", token: 2 },
        signal: new AbortController().signal,
      }),
    );
    finalReport.running([rowOf("final")]);
    await until(() => recordOwedEffects.mock.calls.length === 1, "sentinel write completed");
    expect(recordOwedEffects).toHaveBeenCalledExactlyOnceWith("acme", "root-1", {
      leaseExecutionId: "root-1",
      token: 2,
      waitsFor: "root-1",
      effects: [{ name: "pay", executionId: "c-1" }],
    });
    expect(effectsNowOf).toHaveBeenCalledTimes(3);
  });

  it("warns once per wait with rootExecutionId, error code, and subject when writing fails", async () => {
    const clock = new VirtualClock(new Date(100_000));
    const warn = vi.fn();
    const recordOwedEffects = vi.fn(() => Promise.reject(new Error("boom")));
    const report = new OwedReport(
      asFixture<SettlingParts>({ clock, history: { recordOwedEffects }, log: { warn } }),
      asFixture<ChildrenSettling>({
        tree: TREE,
        lease: { leaseExecutionId: "root-1", token: 1 },
        signal: new AbortController().signal,
      }),
    );

    report.running([rowOf("c-1")]);
    await until(() => warn.mock.calls.length === 1, "first failure logged");
    report.settled();
    await until(() => recordOwedEffects.mock.calls.length === 2, "second failure attempted");

    expect(warn).toHaveBeenCalledOnce();
    expect(warn).toHaveBeenCalledWith(
      "execution-history.failed",
      expect.stringContaining("what the undo of execution root-1 waits for could not be written"),
      { executionId: "root-1", tenantId: "acme" },
    );
  });
});
