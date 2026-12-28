/**
 * #1664: `ReflectionService.scoreSample` on instances of an application — a run is judged and paid for once however many ask, a
 * crashed holder is taken over and its call counted, and no verdict of an erased run is kept, whenever the erasure came.
 */
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { BuiltApplication } from "../../src/application/create-app.js";
import { leasingOf } from "../../src/infrastructure/contracts.js";
import { minutes, usd } from "../../src/units/index.js";
import {
  CodeJudge,
  Desk,
  deskApplication,
  DeskWorkflow,
  judgedRuns,
  NoCardsPolicy,
  ran,
  storeOf,
  ToneJudge,
  toneCertificate,
} from "./fixtures/scoring.applications.js";
import { erasedOn, erasedWhileAtWork } from "../helpers/erased.js";

const ALL = {
  tenantId: "default",
  workflow: "desk-workflow",
  sampleRate: 1,
  maxSpendUsd: usd(1),
} as const;

const NONE = { passed: 0, failed: 0, noVerdict: 0, alreadyClaimed: 0, discarded: 0 };
const ABANDON = { abandonUndo: true } as const;

const code = deskApplication({ judges: [{ workflow: DeskWorkflow, judge: CodeJudge }] });
const certificate = await toneCertificate();
const toned = deskApplication({
  judges: [{ workflow: DeskWorkflow, judge: ToneJudge, certificate }],
});

let desk: Desk;
beforeEach(() => {
  desk = new Desk();
  desk.judgeSays(true);
});
afterEach(() => desk.close());

/** The write of a verdict fails once, as when the instance dies between the model's answer and the store. */
function crashBeforeTheWrite(instance: BuiltApplication): void {
  vi.spyOn(storeOf(instance), "settleScore").mockRejectedValueOnce(new Error("the process died"));
}

describe("#1664: a kept run is scored once", () => {
  it("adds the verdicts to the rollups and reports what they cost", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    desk.judgeSays(false);

    const report = await one.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ ...NONE, failed: 2 });
    expect(report.spentUsd).toBeCloseTo(0.02, 10);
    expect(await judgedRuns(one)).toEqual([0, 2]);
  });

  it("two instances at once score one sample once", async () => {
    const one = await desk.instance(toned);
    const two = await desk.instance(toned);
    await ran(one, 3);

    const reports = await Promise.all([
      one.app.reflection.scoreSample(ALL),
      two.app.reflection.scoreSample(ALL),
    ]);

    expect(desk.judgeCalls).toBe(3);
    expect(reports.reduce((sum, report) => sum + report.passed, 0)).toBe(3);
    expect(reports.reduce((sum, report) => sum + report.alreadyClaimed, 0)).toBe(3);
    expect(await judgedRuns(two)).toEqual([3, 0]);
  });

  it("a second call finds every run scored and spends nothing", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    await one.app.reflection.scoreSample(ALL);

    expect(await one.app.reflection.scoreSample(ALL)).toEqual({
      ...{ ...NONE, alreadyClaimed: 2 },
      ...{ spentUsd: 0, spentTokens: 0 },
    });
    expect(await judgedRuns(one)).toEqual([2, 0]);
  });
});

describe("#1664: an instance that dies while it scores", () => {
  it("is taken over after the lease, not before, and its lost call counts", async () => {
    const one = await desk.instance(toned);
    const two = await desk.instance(toned);
    await ran(one, 1);
    crashBeforeTheWrite(one);
    await expect(one.app.reflection.scoreSample(ALL)).rejects.toThrow("the process died");
    expect(await two.app.reflection.scoreSample(ALL)).toMatchObject({ alreadyClaimed: 1 });

    await desk.clock.advance(minutes(10));
    const report = await two.app.reflection.scoreSample(ALL);

    expect(report).toMatchObject({ passed: 1, alreadyClaimed: 0 });
    expect(report.spentUsd).toBeCloseTo(0.02, 10);
    expect(await judgedRuns(two)).toEqual([1, 0]);
  });

  it("a take-over spends the budget of both calls: the next run is not judged", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    crashBeforeTheWrite(one);
    await expect(one.app.reflection.scoreSample(ALL)).rejects.toThrow("the process died");
    await desk.clock.advance(minutes(10));

    const report = await one.app.reflection.scoreSample({ ...ALL, maxSpendUsd: usd(0.015) });

    expect(report).toMatchObject({ passed: 1, stoppedBy: "spend" });
    expect(desk.judgeCalls).toBe(2);
  });
});

/** The instance as the helpers of an erasure read it: a request waits one lease for the holders of its trees, so they move the clock. */
const erasable = ({ app, infrastructure }: BuiltApplication) => ({
  clock: desk.clock,
  eraseData: (...asked: Parameters<typeof app.eraseData>) => app.eraseData(...asked),
  resolve: () => leasingOf(infrastructure).repository as never,
});

describe("#1664: an erasure while a run is scored", () => {
  it("between the claim and the call: the judge is not asked and nothing is kept", async () => {
    const one = await desk.instance(toned);
    const [run] = await ran(one, 1);
    const store = storeOf(one);
    const claim = store.claimScore.bind(store);
    let erasure: Awaited<ReturnType<typeof erasedWhileAtWork>> | undefined;
    vi.spyOn(store, "claimScore").mockImplementationOnce(async (given) => {
      const claimed = await claim(given);
      // everything is erased; the call returns before its own timeout, the request after the holders' lease
      erasure = await erasedWhileAtWork(erasable(one), { threadId: run?.threadId ?? "" }, ABANDON);
      return claimed;
    });

    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ ...NONE, discarded: 1 });
    expect(desk.judgeCalls).toBe(0);
    await erasure?.completed();
    expect(await judgedRuns(one)).toEqual([0, 0]);
  });

  it("between the call and the write: the verdict is dropped and does not come back", async () => {
    const one = await desk.instance(code);
    const [run] = await ran(one, 1);
    CodeJudge.during = async () => {
      await erasedOn(erasable(one), { threadId: run?.threadId ?? "" }, ABANDON);
    };

    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({ ...NONE, discarded: 1 });
    expect(await judgedRuns(one)).toEqual([0, 0]);
    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject(NONE);
  });
});

describe("#1664: what scoreSample may spend and read", () => {
  it("stops at the call that reaches the limit", async () => {
    const one = await desk.instance(toned);
    await ran(one, 3);

    const report = await one.app.reflection.scoreSample({ ...ALL, maxSpendUsd: usd(0.02) });

    expect(report).toMatchObject({ passed: 2, stoppedBy: "spend" });
    expect(desk.judgeCalls).toBe(2);
  });

  it.each([
    { maxSpendUsd: undefined },
    { maxSpendUsd: 0 },
    { maxSpendUsd: Number.POSITIVE_INFINITY },
    { maxTokens: Number.NaN },
    { maxTokens: Number.POSITIVE_INFINITY },
    { sampleRate: 0 },
    { sampleRate: 1.1 },
    { sinceMs: Number.NaN },
  ])("refuses %o before anything is spent", async (wrong) => {
    const one = await desk.instance(toned);
    await ran(one, 1);

    await expect(
      one.app.reflection.scoreSample({ ...ALL, ...wrong } as never),
    ).rejects.toMatchObject({ code: "config.option" });
    expect(desk.judgeCalls).toBe(0);
  });

  it("a text the PII policy blocks is not sent, and is no verdict", async () => {
    const blocking = deskApplication({
      judges: [{ workflow: DeskWorkflow, judge: ToneJudge, certificate }],
      piiPolicies: [NoCardsPolicy],
    });
    const one = await desk.instance(blocking);
    const [blocked] = await ran(one, 2);
    const { executionHistory } = one.infrastructure;
    const find = executionHistory.findByTenantIdAndExecutionId.bind(executionHistory);
    vi.spyOn(executionHistory, "findByTenantIdAndExecutionId").mockImplementation(
      async (...key) => {
        const kept = await find(...key);
        const isBlocked = kept?.executionId === blocked?.executionId;
        return kept && isBlocked ? { ...kept, output: { text: "4111 1111 1111 1111" } } : kept;
      },
    );

    expect(await one.app.reflection.scoreSample(ALL)).toMatchObject({
      ...{ ...NONE, passed: 1, noVerdict: 1 },
    });
    expect(desk.judgeCalls).toBe(1);
    expect(await judgedRuns(one)).toEqual([1, 0]);
  });

  it("another tenant's runs are not read", async () => {
    const one = await desk.instance(toned);
    await ran(one, 1);

    expect(await one.app.reflection.scoreSample({ ...ALL, tenantId: "globex" })).toMatchObject(
      NONE,
    );
    expect(desk.judgeCalls).toBe(0);
  });
});

describe("#1664: a request sent again under its key", () => {
  const KEYED = { ...ALL, maxSpendUsd: usd(0.02), idempotencyKey: "nightly-24" } as const;

  it("gets the first one's report on any instance, and starts no second paid batch", async () => {
    const one = await desk.instance(toned);
    const two = await desk.instance(toned);
    await ran(one, 5);
    const first = await one.app.reflection.scoreSample(KEYED);
    expect(first).toMatchObject({ passed: 2, stoppedBy: "spend" });

    expect(await two.app.reflection.scoreSample(KEYED)).toEqual(first);

    expect(desk.judgeCalls).toBe(2);
    await two.app.reflection.scoreSample({ ...KEYED, idempotencyKey: "nightly-25" });
    expect(desk.judgeCalls).toBe(4);
  });

  it("is refused while the first still runs, and so is another request under the key", async () => {
    const one = await desk.instance(code);
    await ran(one, 1);
    const asked: unknown[] = [];
    CodeJudge.during = async () => {
      for (const again of [KEYED, { ...KEYED, maxSpendUsd: usd(0.5) }])
        asked.push(await one.app.reflection.scoreSample(again).catch((error: unknown) => error));
    };

    expect(await one.app.reflection.scoreSample(KEYED)).toMatchObject({ passed: 1 });

    const inUse = { code: "reflection.score-key-in-use" };
    expect(asked).toMatchObject([
      { ...inUse, isRunning: true },
      { ...inUse, isRunning: false },
    ]);
  });

  it("goes on after a crash with what is left of the limit, not with a new one", async () => {
    const one = await desk.instance(toned);
    const two = await desk.instance(toned);
    await ran(one, 5);
    const store = storeOf(one);
    const update = store.updateScoreRequest.bind(store);
    vi.spyOn(store, "updateScoreRequest")
      .mockImplementationOnce(update)
      .mockImplementationOnce(update)
      .mockRejectedValue(new Error("the process died"));
    await expect(one.app.reflection.scoreSample(KEYED)).rejects.toThrow("the process died");
    expect(desk.judgeCalls).toBe(2);
    await expect(two.app.reflection.scoreSample(KEYED)).rejects.toMatchObject({ isRunning: true });

    await desk.clock.advance(minutes(10));
    const report = await two.app.reflection.scoreSample(KEYED);

    expect(report).toMatchObject({ passed: 1, stoppedBy: "spend" });
    expect(desk.judgeCalls).toBe(3);
    expect(report.spentUsd).toBeCloseTo(0.02, 10);
  });

  it("goes on at once after the caller stopped it, and after a store that failed once", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    const stopped = await one.app.reflection.scoreSample({ ...KEYED, signal: AbortSignal.abort() });
    expect(stopped).toMatchObject({ ...NONE, stoppedBy: "signal" });
    crashBeforeTheWrite(one);
    await expect(one.app.reflection.scoreSample(KEYED)).rejects.toThrow("the process died");

    // the lost call was paid: one more fits under the limit, on the run nobody holds
    expect(await one.app.reflection.scoreSample(KEYED)).toMatchObject({ passed: 1 });
    expect(desk.judgeCalls).toBe(2);
  });

  it("stops when another instance took its key over", async () => {
    const one = await desk.instance(toned);
    await ran(one, 2);
    vi.spyOn(storeOf(one), "updateScoreRequest").mockResolvedValueOnce(false);

    expect(await one.app.reflection.scoreSample(KEYED)).toMatchObject({
      ...{ ...NONE, stoppedBy: "taken-over" },
    });
    expect(desk.judgeCalls).toBe(0);
  });

  it.each(["", "a\u0000b"])("a key that is none (%j) is refused, and not quoted", async (key) => {
    const one = await desk.instance(toned);
    await expect(
      one.app.reflection.scoreSample({ ...KEYED, idempotencyKey: key }),
    ).rejects.toMatchObject({ code: "config.option" });
  });

  it("one of another tenant is another key", async () => {
    const one = await desk.instance(toned);
    await ran(one, 1);
    await one.app.reflection.scoreSample({ ...KEYED, tenantId: "globex" });

    expect(await one.app.reflection.scoreSample(KEYED)).toMatchObject({ passed: 1 });
  });
});
