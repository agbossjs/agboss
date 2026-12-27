import { describe, expect, it, vi } from "vitest";
import { ExecutionLeaseLostError } from "../../../src/app/lease-lost.js";
import { Idempotency } from "../../../src/app/idempotency.js";
import { OutboundRecovery, Reconciliation } from "../../../src/app/outbound-recovery.js";
import { ExecutionStatus } from "../../../src/app/types.js";
import { CompensationReason, CompensationStatus } from "../../../src/flow/compensation.js";
import { InMemoryOutboundCallRepository } from "../../../src/infrastructure/in-memory-outbound-call.repository.js";
import {
  checkScenario,
  type Baseline,
  type CheckedRun,
} from "../../../src/testing/chaos/chaos-checks.js";
import { CrashRecoveryViolationError } from "../../../src/testing/chaos/chaos-errors.js";
import { ChaosObserver } from "../../../src/testing/chaos/chaos-observer.js";
import { openRun, settle, until } from "../../../src/testing/chaos/chaos-run.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { InMemoryExecutionLeaseRepository } from "../../../src/infrastructure/execution-lease.repository.js";
import { ChaosShopApplication, LookOrderAction } from "./fixtures/chaos-shop.application.js";
import { isFenced, type ZombieEnd } from "../../../src/testing/chaos/chaos-scenario.js";
import { type DiscoveredSeam } from "../../../src/testing/chaos/chaos-report.js";
import { CHAOS_ENV_VARIABLE } from "../../../src/testing/chaos/chaos-types.js";
import { SeamGate, type ArmedSeam } from "../../../src/testing/chaos/seam-gate.js";
import { SeamInterceptor, type SeamCounts } from "../../../src/testing/chaos/seam-interceptor.js";
import { HoldPhase } from "../../../src/testing/holds/hold-points.js";
import { StoreHoldPoint } from "../../../src/testing/holds/store-points.js";

/** #1623 — the crash-recovery helper's parts, each on its own: the checks, the gate, the counting, the events. */

const reserve: DiscoveredSeam = { kind: "runOnce", name: "reserve", occurrence: 1 };
const charge: DiscoveredSeam = { kind: "sendOnce", name: "charge", occurrence: 1 };
const armedAt: ArmedSeam = { seam: reserve, phase: "after-fenced-write-zombie-takeover" };
const site = ' at runOnce "reserve" #1 (after-fenced-write-zombie-takeover): ';

const counts = (part: Partial<SeamCounts> = {}): SeamCounts => ({
  executes: 1,
  sends: 0,
  reconciles: 0,
  isLookup: false,
  ...part,
});

interface RunParts {
  readonly counts?: Readonly<Record<string, SeamCounts>>;
  readonly sideEffects?: Readonly<Record<string, number>>;
  readonly undone?: Readonly<Record<string, number>>;
  readonly ends?: readonly { readonly finish: string; readonly output: unknown }[];
  readonly failures?: readonly Error[];
  readonly takeovers?: readonly { readonly token: number; readonly previousToken?: number }[];
}

/** A run as the checks read it. */
const runOf = (parts: RunParts = {}): CheckedRun => ({
  interceptor: { counts: new Map(Object.entries(parts.counts ?? { reserve: counts() })) },
  sideEffects: new Map(Object.entries(parts.sideEffects ?? { "reserve:o-1": 1 })),
  observer: {
    undone: new Map(Object.entries(parts.undone ?? {})),
    ends: parts.ends ?? [{ finish: "paid-finish", output: { id: "o-1" } }],
    failures: parts.failures ?? [],
    takeovers: parts.takeovers ?? [{ token: 2, previousToken: 1 }],
  },
});

const baselineOf = (
  run: CheckedRun = runOf(),
  status = ExecutionStatus.Finished,
): Baseline<CheckedRun> => ({
  run,
  status,
  output:
    status === ExecutionStatus.Finished
      ? { status, finish: "paid-finish", output: { id: "o-1" } }
      : undefined,
});

const fenced = new ExecutionLeaseLostError({ message: "lost" } as never);

const scenarioOf = (run: CheckedRun, zombie: ZombieEnd = { isSettled: true, error: fenced }) => ({
  run,
  zombie,
});

/** What `checkScenario` throws for `run`, as its message. */
function failureOf(run: CheckedRun, baseline = baselineOf(), zombie?: ZombieEnd): string {
  try {
    checkScenario(baseline, scenarioOf(run, zombie), armedAt);
  } catch (error) {
    if (error instanceof CrashRecoveryViolationError) return error.message;
    throw error;
  }
  return "passed";
}

describe("checkScenario", () => {
  it("passes a run that kept every invariant, and reports it", () => {
    const run = runOf({
      counts: {
        reserve: counts(),
        charge: counts({ executes: 0, sends: 1, reconciles: 2, isLookup: true }),
      },
    });
    const baseline = baselineOf(
      runOf({
        counts: { reserve: counts(), charge: counts({ executes: 0, sends: 1, isLookup: true }) },
      }),
    );
    expect(checkScenario(baseline, scenarioOf(run), armedAt)).toEqual({
      report: {
        seam: reserve,
        faultPhase: "after-fenced-write-zombie-takeover",
        primaryToken: 1,
        takeoverToken: 2,
        executeCallCount: 1,
        reconcileCallCount: 0,
        zombieFenced: true,
        sideEffectCounts: { "reserve:o-1": 1 },
        outputMatchesBaseline: true,
      },
      recovered: { status: ExecutionStatus.Finished, finish: "paid-finish", output: { id: "o-1" } },
    });
    const sendArmed: ArmedSeam = { seam: charge, phase: "after-send-before-complete-takeover" };
    const sent = checkScenario(baseline, scenarioOf(run), sendArmed).report;
    expect([sent.executeCallCount, sent.reconcileCallCount]).toEqual([1, 2]);
    const unsaid = checkScenario(
      baseline,
      scenarioOf(runOf({ takeovers: [{ token: 3 }] })),
      armedAt,
    );
    expect([unsaid.report.primaryToken, unsaid.report.takeoverToken]).toEqual([0, 3]);
  });

  it("fails an effect done more often than in the clean run", () => {
    expect(failureOf(runOf({ counts: { reserve: counts({ executes: 2 }) } }))).toBe(
      `[chaos.duplicate-side-effect]${site}runOnce "reserve" executed 2 times, 1 in the clean run`,
    );
    expect(failureOf(runOf({ counts: { reserve: counts(), extra: counts() } }))).toBe(
      `[chaos.duplicate-side-effect]${site}runOnce "extra" executed 1 times, 0 in the clean run`,
    );
    const resent = counts({ executes: 0, sends: 2, reconciles: 1, isLookup: true });
    expect(failureOf(runOf({ counts: { reserve: counts(), charge: resent } }))).toBe(
      `[chaos.duplicate-side-effect]${site}sendOnce "charge" sent 2 times, 0 in the clean run (reconciled 1 times)`,
    );
    const replayed = counts({ executes: 0, sends: 2 });
    expect(failureOf(runOf({ counts: { reserve: counts(), charge: replayed } }))).toBe("passed");
    expect(failureOf(runOf({ sideEffects: { "reserve:o-1": 2 } }))).toBe(
      `[chaos.duplicate-side-effect]${site}side effect "reserve:o-1" happened 2 times, 1 in the clean run`,
    );
    expect(failureOf(runOf({ sideEffects: { "reserve:o-1": 1, "mail:o-1": 1 } }))).toBe(
      `[chaos.duplicate-side-effect]${site}side effect "mail:o-1" happened 1 times, 0 in the clean run`,
    );
    expect(failureOf(runOf({ undone: { "k-1": 1 } }))).toBe("passed");
    expect(failureOf(runOf({ undone: { "k-1": 2 } }))).toBe(
      `[chaos.undo-twice]${site}the undo of k-1 ended 2 times`,
    );
  });

  it("fails a tree no instance ended, or ended otherwise than the clean run", () => {
    expect(failureOf(runOf({ ends: [] }))).toBe(
      `[chaos.tree-unfinished]${site}no instance ended the tree after the takeover`,
    );
    expect(failureOf(runOf({ ends: [], failures: [new Error("boom")] }))).toBe(
      `[chaos.tree-unfinished]${site}the tree failed after the takeover: boom`,
    );
    expect(failureOf(runOf({ ends: [{ finish: "held-finish", output: { id: "o-1" } }] }))).toBe(
      `[chaos.output-mismatch]${site}the recovered run ended at held-finish with {"id":"o-1"}, the clean run at paid-finish with {"id":"o-1"}`,
    );
    expect(failureOf(runOf({ ends: [{ finish: "paid-finish", output: { id: "o-2" } }] }))).toMatch(
      /output-mismatch/,
    );
    expect(failureOf(runOf({ takeovers: [] }))).toBe(
      `[chaos.tree-unfinished]${site}no instance took the tree over`,
    );
    const paused = baselineOf(runOf(), ExecutionStatus.Paused);
    expect(
      checkScenario(paused, scenarioOf(runOf({ ends: [] })), armedAt).recovered,
    ).toBeUndefined();
    expect(
      checkScenario(paused, scenarioOf(runOf({ ends: [] })), armedAt).report.outputMatchesBaseline,
    ).toBe(false);
  });

  it("fails a thawed primary that was not refused", () => {
    expect(failureOf(runOf(), baselineOf(), { isSettled: false, error: undefined })).toBe(
      `[chaos.zombie-not-fenced]${site}the thawed primary never ended`,
    );
    expect(failureOf(runOf(), baselineOf(), { isSettled: true, error: undefined })).toBe(
      `[chaos.zombie-not-fenced]${site}the thawed primary ended with a result`,
    );
    expect(failureOf(runOf(), baselineOf(), { isSettled: true, error: new Error("late") })).toBe(
      `[chaos.zombie-not-fenced]${site}the thawed primary ended with late`,
    );
  });
});

describe("isFenced", () => {
  it("reads a lost lease and a fenced write as refusals, nothing else", () => {
    expect(isFenced(fenced)).toBe(true);
    expect(isFenced(Object.assign(new Error("x"), { code: "execution.fenced" }))).toBe(true);
    expect(isFenced(Object.assign(new Error("x"), { code: "execution.other" }))).toBe(false);
    expect(isFenced(new Error("x"))).toBe(false);
    expect(isFenced(undefined)).toBe(false);
  });
});

describe("CrashRecoveryViolationError", () => {
  it("names the code, the seam and the phase, and keeps its cause", () => {
    const cause = new Error("inner");
    const error = new CrashRecoveryViolationError({
      code: "chaos.output-mismatch",
      site: { seam: charge, faultPhase: "after-intent-before-send-takeover" },
      detail: "differs",
      cause,
    });
    expect(error.message).toBe(
      '[chaos.output-mismatch] at sendOnce "charge" #1 (after-intent-before-send-takeover): differs',
    );
    expect([error.name, error.code, error.cause]).toEqual([
      "CrashRecoveryViolationError",
      "chaos.output-mismatch",
      cause,
    ]);
    const whole = new CrashRecoveryViolationError({
      code: "chaos.no-idempotency-seams",
      detail: "none",
    });
    expect([whole.message, whole.site, whole.cause, whole.detail]).toEqual([
      "[chaos.no-idempotency-seams]: none",
      undefined,
      undefined,
      "none",
    ]);
    expect(CHAOS_ENV_VARIABLE).toBe("AGBOSS_CHAOS");
  });
});

describe("ChaosObserver", () => {
  it("keeps the root's end and failure, every takeover, the undos that compensated", () => {
    const observer = new ChaosObserver();
    expect(observer.isTreeOver).toBe(false);
    observer.onExecutionStart({
      parentExecutionId: "p",
      workflow: { name: "child" },
    } as never);
    observer.onExecutionStart({
      parentExecutionId: undefined,
      workflow: { name: "root" },
    } as never);
    expect([...observer.started]).toStrictEqual(["root"]);
    observer.onExecutionEnd({
      parentExecutionId: "p",
      finish: { name: "child" },
      output: 1,
    } as never);
    observer.onExecutionError({ parentExecutionId: "p", error: new Error("child") } as never);
    expect(observer.isTreeOver).toBe(false);
    observer.onExecutionEnd({
      parentExecutionId: undefined,
      finish: { name: "root" },
      output: 2,
    } as never);
    expect(observer.ends).toEqual([{ finish: "root", output: 2 }]);
    expect(observer.isTreeOver).toBe(true);
    const failed = new ChaosObserver();
    failed.onExecutionError({ parentExecutionId: undefined, error: new Error("root") } as never);
    expect(failed.failures.map((one) => one.message)).toEqual(["root"]);
    expect(failed.isTreeOver).toBe(true);
    observer.onExecutionLeaseTakeover({ token: 2 } as never);
    expect(observer.takeovers).toEqual([{ token: 2 }]);
    const undone = (key: string, status: CompensationStatus) =>
      ({
        compensated: { idempotencyKey: key },
        status,
        reason: CompensationReason.SidePath,
      }) as never;
    observer.onCompensationEnd(undone("a", CompensationStatus.Compensated));
    observer.onCompensationEnd(undone("a", CompensationStatus.Compensated));
    observer.onCompensationEnd(undone("b", CompensationStatus.Failed));
    expect(Object.fromEntries(observer.undone)).toEqual({ a: 2 });
  });
});

/** Whether `promise` settled within a few turns. */
async function isSettledSoon(promise: Promise<unknown>): Promise<boolean> {
  let isSettled = false;
  void promise.then(() => {
    isSettled = true;
  });
  await settle();
  return isSettled;
}

describe("SeamGate", () => {
  it("holds the armed runOnce after its write, once, until let go", async () => {
    const gate = new SeamGate();
    expect(await isSettledSoon(gate.afterFencedWrite(reserve))).toBe(true);
    gate.arm(armedAt);
    for (const other of [
      { ...reserve, occurrence: 2 },
      { ...reserve, name: "other" },
      { ...reserve, kind: "sendOnce" as const },
    ])
      expect(await isSettledSoon(gate.afterFencedWrite(other))).toBe(true);
    gate.beforeSend(reserve);
    expect(gate.isReached).toBe(false);
    const held = gate.afterFencedWrite(reserve);
    expect(gate.isReached).toBe(true);
    expect(await isSettledSoon(held)).toBe(false);
    expect(await isSettledSoon(gate.afterFencedWrite(reserve))).toBe(true);
    gate.release();
    expect(await isSettledSoon(held)).toBe(true);
    gate.release();
  });

  it("holds the armed sendOnce at its store point and phase", async () => {
    for (const [phase, point, holdPhase] of [
      ["after-intent-before-send-takeover", StoreHoldPoint.OutboundSaveIfAbsent, HoldPhase.After],
      [
        "after-send-before-complete-takeover",
        StoreHoldPoint.OutboundMarkCompleted,
        HoldPhase.Before,
      ],
    ] as const) {
      const gate = new SeamGate();
      gate.arm({ seam: charge, phase });
      gate.beforeSend({ ...charge, occurrence: 2 });
      expect(await isSettledSoon(gate.state.points.reach({ point, phase: holdPhase }))).toBe(true);
      expect(await isSettledSoon(gate.afterFencedWrite(charge))).toBe(true);
      gate.beforeSend(charge);
      const other = holdPhase === HoldPhase.After ? HoldPhase.Before : HoldPhase.After;
      expect(await isSettledSoon(gate.state.points.reach({ point, phase: other }))).toBe(true);
      expect(gate.isReached).toBe(false);
      const held = gate.state.points.reach({ point, phase: holdPhase });
      expect(gate.isReached).toBe(true);
      expect(await isSettledSoon(held)).toBe(false);
      gate.release();
      expect(await isSettledSoon(held)).toBe(true);
      expect(await isSettledSoon(gate.state.points.reach({ point, phase: holdPhase }))).toBe(true);
    }
  });
});

/** `instance`'s own method `name`, as a patch sets it. */
function own(instance: object, name: string, method: (...args: never[]) => unknown): void {
  Object.defineProperty(instance, name, { value: method, writable: true, configurable: true });
}

/** An `Idempotency` whose calls run their callbacks at once, as a fresh store would. */
function fakeIdempotency(): Idempotency {
  const idempotency = Object.create(Idempotency.prototype) as Idempotency;
  own(idempotency, "runOnce", async (options: { execute: () => unknown }) => ({
    result: await options.execute(),
  }));
  own(
    idempotency,
    "sendOnce",
    async (options: {
      send: (call: unknown) => unknown;
      recovery: { reconcile?: (lookup: unknown) => unknown };
    }) => {
      await options.recovery.reconcile?.({ idempotencyKey: "k" });
      return { result: await options.send({ idempotencyKey: "k" }) };
    },
  );
  return idempotency;
}

describe("SeamInterceptor", () => {
  it("counts each name's callbacks on both instances, and discovers the primary's arrivals", async () => {
    let instance = "instance-1";
    const interceptor = new SeamInterceptor("instance-1", () => instance);
    const idempotency = fakeIdempotency();
    interceptor.patch(idempotency);
    const run = (name: string) => idempotency.runOnce({ name, ttl: 1 as never, execute: () => 1 });
    const send = (recovery: OutboundRecovery<unknown>) =>
      idempotency.sendOnce({
        name: "charge",
        target: "t",
        request: {},
        timeout: 1 as never,
        ttl: 1 as never,
        send: () => 2,
        recovery: recovery as never,
      });
    await expect(run("reserve")).resolves.toEqual({ result: 1 });
    await run("reserve");
    await send(OutboundRecovery.permanentLookup(() => Reconciliation.notExecuted()));
    instance = "instance-2";
    await run("reserve");
    await send(OutboundRecovery.lookupWithin(60_000 as never, () => Reconciliation.notExecuted()));
    await send(OutboundRecovery.replayWithin(60_000 as never));
    expect(interceptor.discovered).toEqual([reserve, { ...reserve, occurrence: 2 }, charge]);
    expect(Object.fromEntries(interceptor.counts)).toEqual({
      reserve: { executes: 3, sends: 0, reconciles: 0, isLookup: false },
      charge: { executes: 0, sends: 3, reconciles: 2, isLookup: true },
    });
  });

  it("keeps a recovery's kind and key retention when it counts its lookups", async () => {
    const interceptor = new SeamInterceptor("instance-1", () => "instance-1");
    const kinds: unknown[] = [];
    const idempotency = Object.create(Idempotency.prototype) as Idempotency;
    own(idempotency, "runOnce", () => Promise.resolve());
    own(idempotency, "sendOnce", (options: { recovery: OutboundRecovery<unknown> }) => {
      kinds.push([options.recovery.kind, options.recovery.keyTtl]);
      return Promise.resolve();
    });
    interceptor.patch(idempotency);
    const send = (recovery: OutboundRecovery<unknown>) =>
      idempotency.sendOnce({
        name: "c",
        target: "t",
        request: {},
        timeout: 1 as never,
        ttl: 1 as never,
        send: () => 1,
        recovery: recovery as never,
      });
    await send(OutboundRecovery.permanentLookup(() => Reconciliation.notExecuted()));
    await send(OutboundRecovery.lookupWithin(5_000 as never, () => Reconciliation.notExecuted()));
    await send(OutboundRecovery.replayWithin(7_000 as never));
    expect(kinds).toEqual([
      ["permanent-lookup", undefined],
      ["lookup-within", 5_000],
      ["replay-within", 7_000],
    ]);
  });

  it("holds the primary's armed runOnce after its write, never another instance's", async () => {
    let instance = "instance-2";
    const interceptor = new SeamInterceptor("instance-1", () => instance);
    const idempotency = fakeIdempotency();
    interceptor.patch(idempotency);
    interceptor.arm(armedAt);
    const run = () => idempotency.runOnce({ name: "reserve", ttl: 1 as never, execute: () => 1 });
    expect(await isSettledSoon(run())).toBe(true);
    instance = "instance-1";
    const held = run();
    expect(await isSettledSoon(held)).toBe(false);
    interceptor.gate.release();
    await expect(held).resolves.toEqual({ result: 1 });
  });

  it("holds only the primary's armed sendOnce at its store point", async () => {
    let instance = "instance-2";
    const interceptor = new SeamInterceptor("instance-1", () => instance);
    const idempotency = fakeIdempotency();
    interceptor.patch(idempotency);
    interceptor.arm({ seam: charge, phase: "after-intent-before-send-takeover" });
    const send = () =>
      idempotency.sendOnce({
        name: "charge",
        target: "t",
        request: {},
        timeout: 1 as never,
        ttl: 1 as never,
        send: () => 2,
        recovery: OutboundRecovery.replayWithin(1 as never),
      });
    await send();
    const point = { point: StoreHoldPoint.OutboundSaveIfAbsent, phase: HoldPhase.After };
    expect(await isSettledSoon(interceptor.gate.state.points.reach(point))).toBe(true);
    instance = "instance-1";
    await send();
    expect(await isSettledSoon(interceptor.gate.state.points.reach(point))).toBe(false);
    interceptor.gate.release();
  });

  it("puts an outbound-call store behind its own hold points, and leaves other instances alone", () => {
    const interceptor = new SeamInterceptor("instance-1", () => "instance-1");
    const store = Object.create(InMemoryOutboundCallRepository.prototype) as Record<
      string,
      unknown
    >;
    interceptor.patch(store);
    expect(Object.hasOwn(store, "saveIfAbsent")).toBe(true);
    const other = { runOnce: () => 1 };
    interceptor.patch(other);
    expect(Object.hasOwn(other, "runOnce")).toBe(true);
    expect(other.runOnce()).toBe(1);
    // a store of another contract keeps its own methods
    const leases = Object.create(InMemoryExecutionLeaseRepository.prototype) as object;
    interceptor.patch(leases);
    expect(Object.getOwnPropertyNames(leases)).toEqual([]);
  });

  it("reads the instance of a call from its execution, and names itself outside one", async () => {
    const interceptor = new SeamInterceptor("instance-1");
    const idempotency = fakeIdempotency();
    interceptor.patch(idempotency);
    await expect(
      idempotency.runOnce({ name: "reserve", ttl: 1 as never, execute: () => 1 }),
    ).rejects.toThrow(/verifyCrashRecovery/);
  });
});

/** A class no application lists. */
const Nothing = class Unlisted {
  readonly isNothing = true;
};

describe("openRun", () => {
  it("lets a held primary go when its environment closes", async () => {
    const run = await openRun(ChaosShopApplication, { execute: () => Promise.resolve() as never });
    run.interceptor.arm(armedAt);
    const held = run.interceptor.gate.afterFencedWrite(reserve);
    expect(await isSettledSoon(held)).toBe(false);
    await run.environment.close();
    expect(await isSettledSoon(held)).toBe(true);
  });

  it("hands the scenario the environment's mocks", async () => {
    const run = await openRun(ChaosShopApplication, { execute: () => Promise.resolve() as never });
    try {
      const { context } = run;
      expect(context.mockAction(LookOrderAction)).toBe(
        run.environment.mocks.mockAction(LookOrderAction),
      );
      expect(() => context.mockModel(Nothing as never)).toThrow("mockModel(Unlisted)");
      expect(() => context.mockTool(Nothing as never)).toThrow("mockTool(Unlisted)");
      expect(() => context.mockService(Nothing as never)).toThrow("mockService(Unlisted)");
      expect(() => context.mockMcp(Nothing as never)).toThrow("mockMcp(Unlisted)");
    } finally {
      await run.environment.close();
    }
  });
});

describe("until and settle", () => {
  it("lets a macrotask run between two looks, and settle lets one run", async () => {
    let isDone = false;
    setImmediate(() => {
      isDone = true;
    });
    expect(await until(() => isDone, 1000)).toBe(true);
    let isSettled = false;
    setImmediate(() => {
      isSettled = true;
    });
    await settle();
    expect(isSettled).toBe(true);
  });

  it("gives up only once the wait is past, not when it is reached", async () => {
    const now = vi.spyOn(systemClock, "monotonicNow");
    now.mockReturnValueOnce(100).mockReturnValueOnce(100).mockReturnValue(200);
    let looks = 0;
    try {
      expect(await until(() => (looks += 1) >= 2, 0)).toBe(true);
    } finally {
      now.mockRestore();
    }
  });

  it("waits until met, or tells it never was within the wait", async () => {
    expect(await until(() => true, 0)).toBe(true);
    let turns = 0;
    expect(await until(() => (turns += 1) > 3, 1000)).toBe(true);
    expect(turns).toBe(4);
    expect(await until(() => false, 5)).toBe(false);
  });
});
