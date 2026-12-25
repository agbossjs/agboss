/**
 * #1550: what an ended root tells its instance — the summary of its tree (spend and lost usage, the times, its pauses
 * read from the answers log, the instance's identity), the sample for the window, and what a soft-limit outlier goes to
 * (the history's mark, the log, the count, the observer) — and what it must not do: count a root that rests, fail, or
 * hold a run to a p99 that includes itself. The shard `expectations` mutates `app/ended-expectations.ts`,
 * `application/expectation-reservoir.ts` and `metrics/execution-figures.ts`.
 */
import { describe, expect, it, vi } from "vitest";
import {
  endedOf,
  endedSampleOf,
  endedSummaryOf,
  isEndedStatus,
  observeEnded,
} from "../../src/app/ended-expectations.js";
import {
  ExpectationRecorder,
  ExpectationReservoir,
} from "../../src/application/expectation-reservoir.js";
import { CostReport } from "../../src/finops/usage.js";
import { CostSource } from "../../src/finops/cost-source.js";
import { inShadowRun } from "../../src/experiments/shadow-run.js";
import { ExecutionHistoryStatus } from "../../src/infrastructure/execution-history-types.js";
import { usd } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

vi.mock("../../src/app/run-events.js", () => ({
  executionEventAt: () => ({ executionId: "run-1", workflow: { name: "desk-workflow" } }),
}));
vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({
  nodeRecordIn: (_deps: unknown, name: string) => ({ name }),
}));

const T0 = "2026-01-05T09:00:00.000Z";
const T1 = "2026-01-05T09:00:10.000Z";
const usage = (costUsd: number, outputTokens: number) => ({
  caller: "agent:x",
  model: "m",
  inputTokens: 5,
  outputTokens,
  cacheReadTokens: 0,
  cacheWriteTokens: 0,
  costUsd: usd(costUsd),
  costSource: CostSource.Api,
  provider: "p",
});
const values = (startedAt = T0) =>
  asFixture<never>({
    usage: [usage(0.5, 40)],
    startedAt,
    start: "desk-workflow-start",
    forkEntry: "",
  });
const state = asFixture<never>({ tenantId: "acme", runId: "run-1" });

interface Seen {
  info: { code: string; message: string; subject: unknown }[];
  warn: string[];
  warned: { code: string; subject: unknown }[];
  events: unknown[];
  marks: unknown[];
  counted: unknown[];
}

function depsOf(options: {
  limits?: object;
  clock?: { now: () => Date } | undefined;
  answers?: readonly unknown[];
  failMark?: boolean;
}) {
  const seen: Seen = { info: [], warn: [], warned: [], events: [], marks: [], counted: [] };
  const recorder = new ExpectationRecorder({
    clock: { now: () => new Date(T1) } as never,
    identity: () => ({ buildId: "b", snapshotHash: "s", profile: "prod" }),
    softLimitsOf: () => options.limits,
    onSoftLimit: (breach) => seen.counted.push(breach),
  });
  const deps = asFixture<never>({
    expectations: recorder,
    clock: "clock" in options ? options.clock : { now: () => new Date(T1) },
    pause: {
      answers: {
        findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve(options.answers ?? []),
      },
    },
    log: {
      info: (code: string, message: string, subject: unknown) =>
        seen.info.push({ code, message, subject }),
      warn: (code: string, message: string, subject: unknown) => (
        seen.warn.push(message),
        seen.warned.push({ code, subject })
      ),
    },
    observer: {
      onExecutionSoftLimitExceeded: (event: unknown) => (
        seen.events.push(event),
        Promise.resolve()
      ),
    },
  });
  const history = {
    markAnomaly: (...args: unknown[]) => {
      if (options.failMark === true) return Promise.reject(new Error("store down"));
      seen.marks.push(args);
      return Promise.resolve(true);
    },
  };
  return { deps, recorder, seen, history: asFixture<never>(history) };
}

describe("#1550: which statuses end", () => {
  it("a root that rests or runs is not ended; the others are", () => {
    expect(isEndedStatus(ExecutionHistoryStatus.Paused)).toBe(false);
    expect(isEndedStatus(ExecutionHistoryStatus.Running)).toBe(false);
    for (const status of [
      ExecutionHistoryStatus.Finished,
      ExecutionHistoryStatus.Failed,
      ExecutionHistoryStatus.Stopped,
      ExecutionHistoryStatus.Cancelled,
    ])
      expect(isEndedStatus(status)).toBe(true);
  });
});

describe("#1550: the summary of an ended tree", () => {
  it("counts the checkpoint's usage and the lost passes, and stamps the instance's identity", () => {
    const { deps } = depsOf({});
    const summary = endedSummaryOf(deps, {
      values: values(),
      lostUsage: [usage(0.25, 10)],
      startedAt: T0,
      endedAt: T1,
      pauses: [
        {
          askedAt: new Date("2026-01-05T09:00:02.000Z"),
          resolvedAt: new Date("2026-01-05T09:00:04.000Z"),
        },
      ],
    });

    expect(summary).toEqual({
      totalUsd: 0.75,
      outputTokens: 50,
      totalTokens: 60,
      wallDurationMs: 10_000,
      pauseWaitMs: 2_000,
      activeDurationMs: 8_000,
      buildId: "b",
      snapshotHash: "s",
      profile: "prod",
    });
    expect(CostReport.fromUsage([usage(0.5, 40)]).totalUsd).toBe(0.5);
  });

  it("an instance with no expectations stamps nothing, and no lost usage is none", () => {
    const summary = endedSummaryOf(asFixture<never>({}), {
      values: values(),
      startedAt: T0,
      endedAt: T1,
      pauses: [],
    });

    expect(summary).toMatchObject({ totalUsd: 0.5, activeDurationMs: 10_000 });
    expect(summary).not.toHaveProperty("buildId");
  });

  it("the sample is the workflow's, the start's, the status', the time and the tenant", () => {
    const { deps } = depsOf({});
    const summary = endedSummaryOf(deps, {
      values: values(),
      startedAt: T0,
      endedAt: T1,
      pauses: [],
    });
    if (summary === undefined) throw new Error("no summary");

    expect(
      endedSampleOf(deps, state, {
        values: values(),
        status: ExecutionHistoryStatus.Failed,
        summary,
        endedAt: T1,
      }),
    ).toEqual({
      workflow: "desk-workflow",
      start: "desk-workflow-start",
      status: ExecutionHistoryStatus.Failed,
      endedAtMs: Date.parse(T1),
      tenantId: "acme",
      summary,
    });
  });
});

describe("#1550: endedOf", () => {
  const parts = (over: object = {}) => ({
    values: values(),
    flag: {},
    end: { status: ExecutionHistoryStatus.Finished },
    keeper: undefined,
    ...over,
  });

  it("reads the pauses from the answers log and the time from the clock; an unset start is the end", async () => {
    const answers = [
      {
        askedAt: new Date("2026-01-05T09:00:05.000Z"),
        resolvedAt: new Date("2026-01-05T09:00:09.000Z"),
      },
    ];
    const { deps } = depsOf({ answers });

    const ended = await endedOf(deps, state, parts());
    expect(ended?.summary).toMatchObject({
      pauseWaitMs: 4_000,
      activeDurationMs: 6_000,
      wallDurationMs: 10_000,
    });
    const unset = await endedOf(deps, state, parts({ values: values("") }));
    expect(unset?.summary.wallDurationMs).toBe(0);
  });

  it("the keeper's clock and answers win over the instance's", async () => {
    const { deps } = depsOf({ answers: [{ askedAt: new Date(T0), resolvedAt: new Date(T1) }] });
    const keeper = {
      clock: { now: () => new Date("2026-01-05T09:00:20.000Z") },
      answers: { findPauseAnswersByTenantIdAndRootExecutionId: () => Promise.resolve([]) },
    };

    const ended = await endedOf(deps, state, parts({ keeper }));

    expect(ended?.summary).toMatchObject({ wallDurationMs: 20_000, pauseWaitMs: 0 });
  });

  it("the business clock stands in for a missing one; none at all counts nothing", async () => {
    const { deps } = depsOf({ clock: undefined });
    const business = asFixture<never>({
      ...(deps as object),
      businessClock: { now: () => new Date(T1) },
    });

    expect(await endedOf(deps, state, parts())).toBeUndefined();
    expect((await endedOf(business, state, parts()))?.summary.wallDurationMs).toBe(10_000);
  });

  it("a root that rests, or whose checkpoint no key opens, has nothing to count", async () => {
    const { deps } = depsOf({});

    expect(
      await endedOf(deps, state, parts({ end: { status: ExecutionHistoryStatus.Paused } })),
    ).toBeUndefined();
    expect(
      await endedOf(deps, state, parts({ flag: { checkpointUnreadable: true } })),
    ).toBeUndefined();
  });

  it("a start time that does not read has no summary", async () => {
    const { deps } = depsOf({});

    expect(await endedOf(deps, state, parts({ values: values("not a time") }))).toBeUndefined();
  });

  it("without an answers log the pauses are none", async () => {
    const { deps } = depsOf({});
    const bare = asFixture<never>({ ...(deps as object), pause: undefined });

    expect((await endedOf(bare, state, parts()))?.summary.pauseWaitMs).toBe(0);
  });

  it("a forked run returns its summary but its observe is a no-op that records nothing", async () => {
    const { deps, recorder, history, seen } = depsOf({ limits: { exceedP99Factor: 1.5 } });
    const forked = asFixture<never>({ ...(values() as object), forkEntry: "step-a" });

    const ended = await endedOf(deps, state, parts({ values: forked }));

    expect(ended?.summary.totalUsd).toBe(0.5);
    await expect(ended?.observe(history)).resolves.toBeUndefined();
    expect(recorder.reservoir.isEmpty).toBe(true);
    expect(seen.marks).toEqual([]);
  });

  it("observeEnded does not record or alarm during a shadow run", async () => {
    const { deps, recorder, history, seen } = depsOf({ limits: { exceedP99Factor: 1.5 } });
    const ended = await endedOf(deps, state, parts());
    if (ended === undefined) throw new Error("expected ended");

    await inShadowRun({ sourceExecutionId: "src-1" } as never, () => ended.observe(history));

    expect(recorder.reservoir.isEmpty).toBe(true);
    expect(seen.marks).toEqual([]);
  });
});

describe("#1550: what an outlier goes to", () => {
  const ended = async (
    limits: object | undefined,
    over: { failMark?: boolean; status?: ExecutionHistoryStatus } = {},
  ) => {
    const made = depsOf({ limits, failMark: over.failMark });
    // 100 runs of 5 s: the window the next one is held to
    for (let run = 0; run < 100; run += 1) {
      const sample = {
        workflow: "desk-workflow",
        start: "desk-workflow-start",
        status: ExecutionHistoryStatus.Finished,
        endedAtMs: Date.parse(T0) + run,
        tenantId: "acme",
        summary: {
          totalUsd: 0.1,
          outputTokens: 10,
          totalTokens: 20,
          activeDurationMs: 5_000,
          wallDurationMs: 5_000,
          pauseWaitMs: 0,
          snapshotHash: "s",
          profile: "prod",
        },
      };
      made.recorder.record(sample);
    }
    const slow = await endedOf(made.deps, state, {
      values: values(),
      flag: {},
      end: { status: over.status ?? ExecutionHistoryStatus.Finished },
      keeper: undefined,
    });
    await slow?.observe(made.history);
    return { ...made, slow };
  };

  it("an outlier past p99 × factor is marked, logged, counted and announced once per dimension", async () => {
    const { seen, recorder } = await ended({ exceedP99Factor: 1.5 });

    expect(seen.marks).toEqual([
      ["acme", "run-1", { code: "soft-limit.p99-exceeded", markedAt: T1 }],
    ]);
    expect(seen.info.map((one) => one.code)).toEqual([
      "execution.soft-limit-exceeded",
      "execution.soft-limit-exceeded",
      "execution.soft-limit-exceeded",
    ]);
    expect(seen.info[0]?.message).toBe(
      "execution run-1 went past a soft limit: duration 10000 is above its p99 threshold 7500",
    );
    expect(seen.info[0]?.subject).toEqual({ executionId: "run-1", tenantId: "acme" });
    expect(seen.counted).toEqual([
      { workflow: "desk-workflow", start: "desk-workflow-start", dimension: "duration" },
      { workflow: "desk-workflow", start: "desk-workflow-start", dimension: "output-tokens" },
      { workflow: "desk-workflow", start: "desk-workflow-start", dimension: "usd" },
    ]);
    expect(seen.events[0]).toMatchObject({
      executionId: "run-1",
      start: "desk-workflow-start",
      dimension: "duration",
      basis: "p99",
      observed: 10_000,
      threshold: 7500,
    });
    // it joined the window after being judged against it
    expect(recorder.reservoir.of("desk-workflow", "desk-workflow-start")).toHaveLength(101);
  });

  it("markAnomaly: false leaves the record alone, and no limits, or a run that did not finish, mean no alarm", async () => {
    expect((await ended({ exceedP99Factor: 1.5, markAnomaly: false })).seen.marks).toEqual([]);
    expect((await ended({ exceedP99Factor: 1.5, markAnomaly: false })).seen.events).toHaveLength(3);
    const free = await ended(undefined);
    expect(free.seen.events).toEqual([]);
    expect(free.seen.warn).toEqual([]);
    expect(
      (await ended({ exceedP99Factor: 1.5 }, { status: ExecutionHistoryStatus.Failed })).seen
        .events,
    ).toEqual([]);
  });

  it("a failing store is a warning, never a failure, and the run still joined the window", async () => {
    const { seen, recorder } = await ended({ exceedP99Factor: 1.5 }, { failMark: true });

    expect(seen.warn).toEqual([
      "the soft limits of execution run-1 could not be checked: Error: store down",
    ]);
    expect(seen.warned).toEqual([
      { code: "soft-limit.failed", subject: { executionId: "run-1", tenantId: "acme" } },
    ]);
    expect(recorder.reservoir.of("desk-workflow", "desk-workflow-start")).toHaveLength(101);
  });

  it("an instance with no expectations observes nothing", async () => {
    await expect(
      observeEnded(asFixture<never>({}), state, {
        sample: asFixture<never>({}),
        history: undefined,
      }),
    ).resolves.toBeUndefined();
  });
});

describe("#1550: the window a run is held to", () => {
  const known = (over: object) => ({
    workflow: "desk-workflow",
    start: "desk-workflow-start",
    status: ExecutionHistoryStatus.Finished,
    endedAtMs: Date.parse(T0),
    tenantId: "acme",
    summary: {
      totalUsd: 0.1,
      outputTokens: 10,
      totalTokens: 20,
      activeDurationMs: 5_000,
      wallDurationMs: 5_000,
      pauseWaitMs: 0,
      snapshotHash: "s",
      profile: "prod",
      ...over,
    },
  });

  it("counts only the finished runs of its own build and profile, and others never raise the p99 it is held to", async () => {
    const made = depsOf({ limits: { exceedP99Factor: 1.5 } });
    for (let run = 0; run < 100; run += 1) made.recorder.record(known({}));
    // 100 more that must not count: another snapshot, another profile, not finished
    for (let run = 0; run < 100; run += 1) {
      made.recorder.record(known({ snapshotHash: "other", activeDurationMs: 900_000 }));
      made.recorder.record(known({ profile: "dev", activeDurationMs: 900_000 }));
      made.recorder.record({
        ...known({ activeDurationMs: 900_000 }),
        status: ExecutionHistoryStatus.Failed,
      });
    }

    const slow = await endedOf(made.deps, state, {
      values: values(),
      flag: {},
      end: { status: ExecutionHistoryStatus.Finished },
      keeper: undefined,
    });
    await slow?.observe(undefined);

    expect(made.seen.events.map((event) => (event as { dimension: string }).dimension)).toEqual([
      "duration",
      "output-tokens",
      "usd",
    ]);
  });

  it("with fewer than 100 of its own it is held to nothing, however many others there are", async () => {
    const made = depsOf({ limits: { exceedP99Factor: 1.5 } });
    for (let run = 0; run < 99; run += 1) made.recorder.record(known({}));
    for (let run = 0; run < 100; run += 1) made.recorder.record(known({ snapshotHash: "other" }));

    const slow = await endedOf(made.deps, state, {
      values: values(),
      flag: {},
      end: { status: ExecutionHistoryStatus.Finished },
      keeper: undefined,
    });
    await slow?.observe(undefined);

    expect(made.seen.events).toEqual([]);
  });
});

describe("#1550: the window", () => {
  const sample = (n: number) => ({
    workflow: "w",
    start: "s",
    status: ExecutionHistoryStatus.Finished,
    endedAtMs: n,
    summary: {
      totalUsd: 0,
      outputTokens: 0,
      totalTokens: 0,
      activeDurationMs: n,
      wallDurationMs: n,
      pauseWaitMs: 0,
    },
  });

  it("keeps the latest `capacity` per start, drops the oldest, and says whether it holds anything", () => {
    const reservoir = new ExpectationReservoir(3);
    expect(reservoir.isEmpty).toBe(true);
    expect(reservoir.capacity).toBe(3);
    for (const n of [1, 2, 3, 4]) reservoir.add(sample(n));
    reservoir.add({ ...sample(9), start: "other" });

    expect(reservoir.isEmpty).toBe(false);
    expect(reservoir.of("w", "s").map((one) => one.endedAtMs)).toEqual([2, 3, 4]);
    expect(reservoir.of("w", "none")).toEqual([]);
    expect(reservoir.all()).toHaveLength(4);
    expect(new ExpectationReservoir().capacity).toBe(1000);
  });

  it("the recorder tells its meters, answers for its build, and reads its own window on the instance's clock", () => {
    const told: unknown[] = [];
    const recorder = new ExpectationRecorder({
      clock: { now: () => new Date(100) } as never,
      identity: () => ({ snapshotHash: "s" }),
      softLimitsOf: (workflow) => (workflow === "w" ? { exceedP99Factor: 2 } : undefined),
      onEnded: (figures) => told.push(figures),
    });
    const one = { ...sample(50), summary: { ...sample(50).summary, snapshotHash: "s" } };
    recorder.record(one);

    expect(told).toEqual([
      { workflow: "w", start: "s", status: ExecutionHistoryStatus.Finished, summary: one.summary },
    ]);
    expect(recorder.identity()).toEqual({ snapshotHash: "s" });
    expect(recorder.softLimitsOf("w")).toEqual({ exceedP99Factor: 2 });
    expect(recorder.softLimitsOf("x")).toBeUndefined();
    expect(recorder.expectations({ windowMs: 1000 })).toHaveLength(1);
    expect(recorder.expectations({ windowMs: 10 })).toEqual([]);
    expect(recorder.expectations()[0]?.source).toBe("execution-history");
  });
});
