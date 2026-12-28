/**
 * #1843 / #1552 (hold-policy shard): direct unit tests for `hold-calls-pending`, `hold-calls-settled`,
 * `hold-calls-asked`, `hold-policy-actions.liftedUnderLease`, and `hold-policy-look` edge branches.
 */
import { describe, expect, it, vi } from "vitest";
import { askLiftedOf, keptAsk, markAskLifted } from "../../src/app/calls-asked.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import { callsAskedAgain, ASK_AFTER } from "../../src/application/hold-calls-asked.js";
import {
  dueAtOf,
  isLeftAlone,
  isReadyUnderLease,
  isResumingEpoch,
  liftOutcomeOf,
  overAt,
  pendingRowsOf,
  policyLiftSeqOf,
} from "../../src/application/hold-calls-pending.js";
import { callsSettledLifted } from "../../src/application/hold-calls-settled.js";
import {
  HOLD_POLICY_ACTOR,
  liftedUnderLease,
  type HoldPolicySources,
  type HoldPolicyWorkflow,
  type Looked,
} from "../../src/application/hold-policy-actions.js";
import { holdPolicyLookOf } from "../../src/application/hold-policy-look.js";
import { resolvedHoldPolicy } from "../../src/application/hold-policy.js";
import { TTL_RETRY_AFTER } from "../../src/application/hold-action-plan.js";
import { keepUnknownEffects } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { BudgetScope } from "../../src/budgets/budget.js";
import { OutboundCallLeaseState } from "../../src/infrastructure/execution-audit-log.repository.js";
import { HoldReason, type HeldTree } from "../../src/infrastructure/execution-hold.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { OutboundCallStatus } from "../../src/infrastructure/outbound-call-status.js";
import type { OutboundCallRecord } from "../../src/infrastructure/outbound-call-record.js";
import { StatusTrigger, type Turn } from "../../src/turns/index.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";

const NOW = 1_000_000;
const TREE: HeldTree = {
  tenantId: "t-1",
  rootExecutionId: "root-1",
  hold: {
    reason: HoldReason.EffectOutcomeUnknown,
    heldAt: NOW - minutes(5),
    liftAt: null,
    holdEpoch: 2,
  },
};

const callRow = (over: Partial<OutboundCallRecord> = {}): OutboundCallRecord =>
  asFixture<OutboundCallRecord>({
    name: "charge",
    operation: "charge",
    target: "stripe",
    idempotencyKey: "k-1",
    executionId: "root-1",
    rootExecutionId: "root-1",
    tenantId: "t-1",
    leaseExecutionId: "root-1",
    token: 1,
    status: OutboundCallStatus.Pending,
    timeout: seconds(10),
    attemptStartedAt: new Date(NOW - minutes(2)).toISOString(),
    recordedAt: new Date(NOW - minutes(2)).toISOString(),
    ...over,
  });

const makeLog = () => ({
  debug: vi.fn(),
  info: vi.fn(),
  warn: vi.fn(),
  error: vi.fn(),
});

const makeSources = (over: Record<string, unknown> = {}) => {
  const db = new InMemoryDatabase();
  const trees = new InMemoryExecutionTreeRepository(db);
  const log = makeLog();
  const leaseRelease = vi.fn(() => Promise.resolve());
  const counter = vi.fn();
  const pauseOf = vi.fn().mockResolvedValue({ hold: TREE.hold });
  const markedOf = vi.fn().mockResolvedValue({});
  const latchHoldLift = vi.fn().mockResolvedValue({ ...TREE.hold, liftAt: NOW });
  const clearFrameworkHold = vi.fn().mockResolvedValue(true);
  const planHoldAction = vi.fn().mockResolvedValue(undefined);
  const listHeldTrees = vi.fn().mockResolvedValue({ items: [TREE] });
  const findAllByTenantIdAndRootExecutionId = vi.fn().mockResolvedValue([callRow()]);
  const findByKey = vi.fn().mockResolvedValue(undefined);
  const leaseStateOf = vi.fn().mockResolvedValue(OutboundCallLeaseState.Ended);
  const findByTenantIdAndRunId = vi.fn().mockResolvedValue({ threadId: "th-1", workflow: "wf" });
  const statusHistory = vi.fn().mockResolvedValue([]);
  const saveAll = vi.fn().mockResolvedValue(undefined);
  const saveIfAbsent = vi.fn().mockResolvedValue(true);
  const markCompleted = vi.fn().mockResolvedValue(undefined);
  const infra = {
    clock: new VirtualClock(new Date(NOW)),
    executionTrees: trees,
    outboundCalls: {
      findAllByTenantIdAndRootExecutionId,
      findByKey,
      findByTenantIdAndIdempotencyKey: findByKey,
      leaseStateOf,
      saveIfAbsent,
      markCompleted,
    },
    records: { findByTenantIdAndRunId, statusHistory },
    costLedger: { saveAll },
    pauses: { findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue([]) },
    pausedExecutions: { findAllByTenantIdAndRootExecutionId: vi.fn().mockResolvedValue([]) },
    executionLeases: {
      pauseOf,
      markedOf,
      latchHoldLift,
      clearFrameworkHold,
      planHoldAction,
      listFrameworkHolds: listHeldTrees,
    },
  };
  const sources = asFixture<HoldPolicySources>({
    infrastructure: infra,
    log,
    takeLease: vi.fn().mockResolvedValue({ token: 5, release: leaseRelease }),
    workflows: new Map<string, HoldPolicyWorkflow>([
      [
        "wf",
        asFixture<HoldPolicyWorkflow>({
          holdPolicy: undefined,
          probe: vi.fn(),
          channelOf: vi.fn(),
          cancel: vi.fn(),
        }),
      ],
    ]),
    own: { ref: { buildId: "b-1", snapshotHash: "h", buildSequence: 1 } },
    onAction: counter,
    ...over,
  });
  return {
    sources,
    trees,
    log,
    leaseRelease,
    counter,
    pauseOf,
    markedOf,
    latchHoldLift,
    clearFrameworkHold,
    planHoldAction,
    listHeldTrees,
    findAllByTenantIdAndRootExecutionId,
    findByKey,
    leaseStateOf,
    findByTenantIdAndRunId,
    statusHistory,
    saveAll,
  };
};

const makeLooked = (tree: HeldTree = TREE, now = NOW): Looked => ({
  tree,
  record: asFixture<Turn>({ threadId: "th-1", workflow: "wf" }),
  workflow: asFixture<HoldPolicyWorkflow>({
    holdPolicy: undefined,
    probe: vi.fn(),
    channelOf: vi.fn(),
    cancel: vi.fn(),
  }),
  policy: resolvedHoldPolicy(tree.hold.reason, undefined, undefined),
  now,
});

describe("hold-calls-pending units", () => {
  it("overAt handles missing, non-pending, untimed, negative, non-finite, zero, and unparseable timestamps", () => {
    expect(overAt(undefined)).toBeUndefined();
    expect(overAt(callRow({ status: OutboundCallStatus.Completed }))).toBeUndefined();
    expect(overAt(callRow({ timeout: undefined }))).toBeUndefined();
    expect(overAt(callRow({ timeout: Number.NaN }))).toBeUndefined();
    expect(overAt(callRow({ timeout: -1 }))).toBeUndefined();
    expect(overAt(callRow({ attemptStartedAt: "invalid", recordedAt: "invalid" }))).toBeUndefined();
    const start = Date.parse("2026-01-01T00:00:00.000Z");
    expect(overAt(callRow({ timeout: 0, attemptStartedAt: new Date(start).toISOString() }))).toBe(
      start,
    );
  });

  it("pendingRowsOf filters tree rows, fetches missing calls, rejects non-pending/unreadable, and warns only for timed unreadable rows", async () => {
    const ctx = makeSources();
    const other = callRow({ idempotencyKey: "other" });
    const completed = callRow({ idempotencyKey: "k-1", status: OutboundCallStatus.Completed });
    const pending = callRow({ idempotencyKey: "k-1" });
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([other, completed, pending]);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1"])).toEqual([pending]);

    // Missing from tree rows -> fetched via readableCallOf; undefined rejects
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([pending]);
    ctx.findByKey.mockResolvedValueOnce(undefined);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1", "k-2"])).toBeUndefined();

    // Missing from tree rows -> fetched via readableCallOf; valid pending row accepted
    const k2 = callRow({ idempotencyKey: "k-2" });
    ctx.findByKey.mockResolvedValueOnce(k2);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1", "k-2"])).toEqual([pending, k2]);

    // Only a Completed row for a wanted key -> rejected (even alongside another Pending key)
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([completed]);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1"])).toBeUndefined();
    const k2Pending = callRow({ idempotencyKey: "k-2" });
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([completed, k2Pending]);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1", "k-2"])).toBeUndefined();

    // Unreadable flag -> rejected without warning
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([
      callRow({ idempotencyKey: "k-1", unreadable: true }),
    ]);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1"])).toBeUndefined();
    expect(ctx.log.warn).not.toHaveBeenCalled();

    // Missing timeout -> rejected without warning
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([
      callRow({ idempotencyKey: "k-1", timeout: undefined }),
    ]);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1"])).toBeUndefined();
    expect(ctx.log.warn).not.toHaveBeenCalled();

    // Timed but unparseable timestamp -> rejected WITH descriptive warning
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([
      callRow({ idempotencyKey: "k-1", attemptStartedAt: "bad", recordedAt: "bad" }),
    ]);
    expect(await pendingRowsOf(ctx.sources, TREE, ["k-1"])).toBeUndefined();
    expect(ctx.log.warn).toHaveBeenCalledWith(
      "hold.call-time-unreadable",
      expect.stringContaining('outbound call "charge" (k-1) of execution root-1'),
      expect.objectContaining({ executionId: "root-1", tenantId: "t-1" }),
    );
  });

  it("dueAtOf rejects non-finite heldAt/wait or invalid rows and takes the latest end", () => {
    expect(dueAtOf(Number.NaN, 1000, [])).toBeUndefined();
    expect(dueAtOf(0, Number.NaN, [])).toBeUndefined();
    expect(dueAtOf(0, 1000, [callRow({ timeout: undefined })])).toBeUndefined();
    const start = NOW - 5000;
    const row = callRow({ attemptStartedAt: new Date(start).toISOString(), timeout: 10_000 });
    expect(dueAtOf(Number.NEGATIVE_INFINITY, 1000, [row])).toBeUndefined();
    expect(dueAtOf(0, Number.NEGATIVE_INFINITY, [row])).toBeUndefined();
    expect(dueAtOf(NOW, 5000, [row])).toBe(NOW + 5000);
    expect(dueAtOf(NOW, 1000, [row])).toBe(start + 10_000);

    // -0 + -0 is -0 while Date.parse("1970-01-01T00:00:00.000Z") + 0 is +0; strict > keeps -0
    const atEpochZero = callRow({
      attemptStartedAt: "1970-01-01T00:00:00.000Z",
      timeout: 0,
    });
    expect(Object.is(dueAtOf(-0, -0, [atEpochZero]), -0)).toBe(true);
  });

  it("isLeftAlone returns false when onLift is not continues, and isResumingEpoch uses some", async () => {
    const ctx = makeSources();
    await ctx.trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, "cancel");
    expect(await isLeftAlone(ctx.sources, TREE)).toBe(false);
    expect(
      isResumingEpoch(2, [
        { asks: { last: { liftedEpoch: 2 } } },
        { asks: { last: { liftedEpoch: 1 } } },
      ]),
    ).toBe(true);
    expect(isResumingEpoch(3, [{ asks: { last: { liftedEpoch: 2 } } }])).toBe(false);
  });

  it("isReadyUnderLease checks hold epoch/reason on resume, fresh rows, dueAt, and holder liveness", async () => {
    const ctx = makeSources();
    const asked = [{ callId: "k-1", asks: { last: { liftedEpoch: TREE.hold.holdEpoch } } }];
    // Hold cleared, resuming epoch, pauseOf has undefined hold -> false
    ctx.pauseOf.mockResolvedValue({ hold: undefined });
    expect(await isReadyUnderLease(ctx.sources, makeLooked(), asked, 0)).toBe(false);

    // Hold cleared, resuming epoch, wrong reason -> false
    ctx.pauseOf.mockResolvedValue({ hold: { ...TREE.hold, reason: HoldReason.NoCompatibleBuild } });
    expect(await isReadyUnderLease(ctx.sources, makeLooked(), asked, 0)).toBe(false);

    // Fresh rows unreadable -> false
    ctx.pauseOf.mockResolvedValue({ hold: TREE.hold });
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([]);
    expect(await isReadyUnderLease(ctx.sources, makeLooked(), asked, 0)).toBe(false);

    // Not yet due -> false
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([callRow()]);
    expect(await isReadyUnderLease(ctx.sources, makeLooked(), asked, minutes(10))).toBe(false);

    // Due and sender dead -> true
    expect(await isReadyUnderLease(ctx.sources, makeLooked(), asked, 0)).toBe(true);
  });

  it("policyLiftSeqOf and liftOutcomeOf handle missing history, missing record, non-LiftHold rows, and errors", async () => {
    const noHist = makeSources();
    (noHist.sources.infrastructure.records as { statusHistory?: unknown }).statusHistory =
      undefined;
    expect(await policyLiftSeqOf(noHist.sources, TREE)).toEqual({ isKnown: false });
    expect(noHist.findByTenantIdAndRunId).not.toHaveBeenCalled();

    const noRec = makeSources();
    noRec.findByTenantIdAndRunId.mockResolvedValue(undefined);
    expect(await policyLiftSeqOf(noRec.sources, TREE)).toEqual({ isKnown: false });
    expect(noRec.statusHistory).not.toHaveBeenCalled();

    const throws = makeSources();
    throws.statusHistory.mockRejectedValue(new Error("boom"));
    expect(await policyLiftSeqOf(throws.sources, TREE)).toEqual({ isKnown: false });

    const mixed = makeSources();
    mixed.statusHistory.mockResolvedValue([
      { seq: 1, trigger: StatusTrigger.LiftHold, actor: HOLD_POLICY_ACTOR },
      { seq: 2, trigger: StatusTrigger.Cancel, actor: "operator" },
    ]);
    expect(await policyLiftSeqOf(mixed.sources, TREE)).toEqual({
      isKnown: true,
      seq: 1,
      actor: HOLD_POLICY_ACTOR,
    });

    expect(
      liftOutcomeOf({ isKnown: false }, { isKnown: true, seq: 1, actor: HOLD_POLICY_ACTOR }),
    ).toBe("unknown");
    expect(liftOutcomeOf({ isKnown: true, seq: 1 }, { isKnown: false })).toBe("unknown");
    expect(liftOutcomeOf({ isKnown: true, seq: 1 }, { isKnown: true, seq: undefined })).toBe(
      "unknown",
    );
    expect(
      liftOutcomeOf({ isKnown: true, seq: 1 }, { isKnown: true, seq: 1, actor: HOLD_POLICY_ACTOR }),
    ).toBe("unknown");
    expect(
      liftOutcomeOf({ isKnown: true, seq: 1 }, { isKnown: true, seq: 2, actor: HOLD_POLICY_ACTOR }),
    ).toBe("policy");
    expect(liftOutcomeOf({ isKnown: true, seq: 1 }, { isKnown: true, seq: 2, actor: "ada" })).toBe(
      "operator",
    );
  });
});

describe("hold-calls-settled units", () => {
  const setupSettled = async (status: OutboundCallStatus) => {
    const ctx = makeSources();
    await keepUnknownEffects({ trees: ctx.trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    const settledRow = callRow({
      status,
      result: '{"ok":true}',
      cost: {
        usd: 1.5,
        ledgerId: "outbound:k-1:price",
        service: "outbound:stripe",
        counters: [
          {
            budget: "tenant-daily",
            scope: BudgetScope.Tenant,
            key: "t-1",
            period: "2026-10-20",
          },
        ],
      },
      endedAt: new Date(NOW).toISOString(),
    });
    ctx.findByKey.mockResolvedValue(settledRow);
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([settledRow]);
    return ctx;
  };

  it("returns false without booking when calls are not settled", async () => {
    const ctx = await setupSettled(OutboundCallStatus.Pending);
    expect(await callsSettledLifted(ctx.sources, makeLooked())).toBe(false);
    expect(ctx.saveAll).not.toHaveBeenCalled();
  });

  it("keeps hold and returns false when booking throws", async () => {
    const ctx = await setupSettled(OutboundCallStatus.Completed);
    ctx.saveAll.mockRejectedValue(new Error("ledger down"));
    expect(await callsSettledLifted(ctx.sources, makeLooked())).toBe(false);
    expect(ctx.clearFrameworkHold).not.toHaveBeenCalled();
  });

  it("books and lifts settled calls, logging and counting lifted vs gone", async () => {
    const ctx = await setupSettled(OutboundCallStatus.Completed);
    expect(await callsSettledLifted(ctx.sources, makeLooked())).toBe(true);
    expect(ctx.saveAll).toHaveBeenCalledTimes(1);
    expect(ctx.clearFrameworkHold).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({ reason: "auto-lift: its outbound calls ended" }),
      expect.anything(),
    );
    expect(ctx.counter).toHaveBeenCalledWith(
      expect.objectContaining({ action: "auto-lift", outcome: "lifted" }),
    );
    expect(ctx.log.info).toHaveBeenCalledWith(
      "hold.calls-settled",
      expect.stringContaining("execution root-1 goes on"),
      expect.objectContaining({ executionId: "root-1", tenantId: "t-1" }),
    );
    expect(ctx.clearFrameworkHold).toHaveBeenCalledTimes(1);

    const gone = await setupSettled(OutboundCallStatus.Completed);
    gone.pauseOf.mockResolvedValue({ hold: undefined });
    expect(await callsSettledLifted(gone.sources, makeLooked())).toBe(true);
    expect(gone.counter).toHaveBeenCalledWith(
      expect.objectContaining({ action: "auto-lift", outcome: "gone" }),
    );
    expect(gone.log.info).not.toHaveBeenCalled();
  });
});

describe("hold-policy-actions liftedUnderLease", () => {
  it("respects the before callback returning false vs true", async () => {
    const ctx = makeSources();
    expect(
      await liftedUnderLease(ctx.sources, makeLooked(), "reason", () => Promise.resolve(false)),
    ).toBe(false);
    expect(ctx.clearFrameworkHold).not.toHaveBeenCalled();

    expect(
      await liftedUnderLease(ctx.sources, makeLooked(), "reason", () => Promise.resolve(true)),
    ).toBe(true);
    expect(ctx.clearFrameworkHold).toHaveBeenCalledTimes(1);
  });
});

describe("hold-calls-asked units", () => {
  it("ignores non-EffectOutcomeUnknown holds and non-askable or non-to-settle effects", async () => {
    const ctx = makeSources();
    const otherTree: HeldTree = {
      ...TREE,
      hold: { ...TREE.hold, reason: HoldReason.NoCompatibleBuild },
    };
    await keepUnknownEffects({ trees: ctx.trees, tree: otherTree }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    expect(await callsAskedAgain(ctx.sources, makeLooked(otherTree))).toStrictEqual({
      isLifted: false,
      since: { heldAt: otherTree.hold.heldAt, holdEpoch: otherTree.hold.holdEpoch },
    });
    expect(ctx.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();

    // Mix of askable and non-askable effects -> returns empty asked list (no askLiftedOf lookup)
    await keepUnknownEffects({ trees: ctx.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
      { name: "b", callId: "k-2", executionId: "root-1" },
    ]);
    ctx.findByKey.mockResolvedValue(callRow({ status: OutboundCallStatus.Pending }));
    const res = await callsAskedAgain(ctx.sources, makeLooked());
    expect(res).toEqual({
      isLifted: false,
      since: { heldAt: TREE.hold.heldAt, holdEpoch: TREE.hold.holdEpoch },
    });
    expect(ctx.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();

    // Effect with undefined callId -> empty asked list (even when previous epoch was ask-lifted)
    const ctx2 = makeSources();
    await markAskLifted({ trees: ctx2.trees, tree: TREE }, TREE.hold.holdEpoch - 1, {
      heldAt: TREE.hold.heldAt - minutes(10),
      holdEpoch: TREE.hold.holdEpoch - 1,
    });
    await keepUnknownEffects({ trees: ctx2.trees, tree: TREE }, "root-1", [
      { name: "a", executionId: "root-1", isAskable: true },
    ]);
    const findInTreeSpy = vi.spyOn(ctx2.trees, "findByIdInTree");
    expect(await callsAskedAgain(ctx2.sources, makeLooked())).toEqual({
      isLifted: false,
      since: { heldAt: TREE.hold.heldAt, holdEpoch: TREE.hold.holdEpoch },
    });
    expect(findInTreeSpy.mock.calls.map(([, key]) => key)).toEqual([
      "@agboss/effects-unknown/0",
      "@agboss/effects-unknown/1",
    ]);
    expect(ctx2.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();

    // Effect not to-settle -> empty asked list
    const ctx3 = makeSources();
    await keepUnknownEffects({ trees: ctx3.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
      {
        name: "b",
        callId: "k-2",
        executionId: "root-1",
        isAskable: true,
        needsUndoByHand: true,
      },
    ]);
    ctx3.findByKey.mockResolvedValue(callRow({ status: OutboundCallStatus.Pending }));
    expect((await callsAskedAgain(ctx3.sources, makeLooked())).askAt).toBeUndefined();
    expect(ctx3.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();
  });

  it("uses max ask count across calls, stops after MAX_ASKS, handles failed count/latch/left-alone/clear, and logs exact count", async () => {
    const ctx = makeSources();
    await keepUnknownEffects({ trees: ctx.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
      { name: "b", callId: "k-2", executionId: "root-1", isAskable: true },
    ]);
    const k1 = callRow({
      idempotencyKey: "k-1",
      attemptStartedAt: new Date(NOW - minutes(20)).toISOString(),
    });
    const k2 = callRow({
      idempotencyKey: "k-2",
      attemptStartedAt: new Date(NOW - minutes(20)).toISOString(),
    });
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([k1, k2]);
    ctx.findByKey.mockImplementation((_t: unknown, id: string) =>
      Promise.resolve(id === "k-1" ? k1 : k2),
    );
    // k-2 was already asked once (times = 1), k-1 never (times = 0): max is 1 -> wait is ASK_AFTER[1] (10m)
    await keptAsk({ trees: ctx.trees, tree: TREE }, "k-2", 0, {
      askedAt: NOW - minutes(15),
      liftedEpoch: 1,
      since: { heldAt: TREE.hold.heldAt, holdEpoch: 1 },
    });
    const waiting = await callsAskedAgain(ctx.sources, makeLooked());
    expect(waiting.askAt).toBe(TREE.hold.heldAt + (ASK_AFTER[1] ?? 0));

    // Advance past ASK_AFTER[1], fail latchHoldLift -> retries later
    ctx.latchHoldLift.mockResolvedValueOnce({ ...TREE.hold, liftAt: null });
    const retry = await callsAskedAgain(
      ctx.sources,
      makeLooked(TREE, TREE.hold.heldAt + minutes(15)),
    );
    expect(retry.isLifted).toBe(false);
    expect(retry.askAt).toBeDefined();

    // Advance past ASK_AFTER[1] and succeed lift -> logs max ask count (2 of 3), not min (1 of 3)
    const twoLifted = await callsAskedAgain(
      ctx.sources,
      makeLooked(TREE, TREE.hold.heldAt + minutes(15)),
    );
    expect(twoLifted.isLifted).toBe(true);
    expect(ctx.log.info).toHaveBeenCalledWith(
      "hold.calls-asked-again",
      expect.stringContaining("(2 of 3)"),
      expect.anything(),
    );

    // Exhausted asks (times === MAX_ASKS) return undefined without reading outboundCalls
    const ctxMax = makeSources();
    await keepUnknownEffects({ trees: ctxMax.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    for (let t = 0; t < ASK_AFTER.length; t += 1) {
      await keptAsk({ trees: ctxMax.trees, tree: TREE }, "k-1", t, {
        askedAt: NOW - minutes(30),
        liftedEpoch: t + 1,
        since: { heldAt: TREE.hold.heldAt, holdEpoch: 1 },
      });
    }
    expect((await callsAskedAgain(ctxMax.sources, makeLooked())).askAt).toBeUndefined();
    expect(ctxMax.findAllByTenantIdAndRootExecutionId).not.toHaveBeenCalled();

    // Non-finite heldAt -> dueAtOf is undefined -> returns no askAt and never takes a lease
    const ctxBadHeldAt = makeSources();
    await keepUnknownEffects({ trees: ctxBadHeldAt.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    const badTree: HeldTree = {
      ...TREE,
      hold: { ...TREE.hold, heldAt: Number.NEGATIVE_INFINITY },
    };
    const badRes = await callsAskedAgain(ctxBadHeldAt.sources, makeLooked(badTree));
    expect(badRes.askAt).toBeUndefined();
    expect(ctxBadHeldAt.sources.takeLease).not.toHaveBeenCalled();

    // All asked calls carry liftedEpoch = holdEpoch - 1, while askLiftedOf is undefined -> keeps own since
    const ctxNoLifted = makeSources();
    await keepUnknownEffects({ trees: ctxNoLifted.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    await keptAsk({ trees: ctxNoLifted.trees, tree: TREE }, "k-1", 0, {
      askedAt: NOW - minutes(15),
      liftedEpoch: TREE.hold.holdEpoch - 1,
      since: { heldAt: TREE.hold.heldAt, holdEpoch: TREE.hold.holdEpoch - 1 },
    });
    expect(await callsAskedAgain(ctxNoLifted.sources, makeLooked())).toEqual({
      isLifted: false,
      since: { heldAt: TREE.hold.heldAt, holdEpoch: TREE.hold.holdEpoch },
      askAt: TREE.hold.heldAt + (ASK_AFTER[1] ?? 0),
    });

    // Succeed lift with unknown history -> returns true without re-reading history or calling markAskLifted
    const ctxOk = makeSources();
    await keepUnknownEffects({ trees: ctxOk.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    const row = callRow({
      idempotencyKey: "k-1",
      attemptStartedAt: new Date(NOW - minutes(20)).toISOString(),
    });
    ctxOk.findAllByTenantIdAndRootExecutionId.mockResolvedValue([row]);
    ctxOk.findByKey.mockResolvedValue(row);
    ctxOk.statusHistory.mockRejectedValue(new Error("history down"));
    const ok = await callsAskedAgain(ctxOk.sources, makeLooked());
    expect(ok.isLifted).toBe(true);
    expect(ctxOk.statusHistory).toHaveBeenCalledTimes(1);
    expect(ctxOk.log.info).toHaveBeenCalledWith(
      "hold.calls-asked-again",
      expect.stringContaining("(1 of 3)"),
      expect.anything(),
    );
    expect(
      await askLiftedOf({ trees: ctxOk.trees, tree: TREE }, TREE.hold.holdEpoch),
    ).toBeUndefined();

    // Cancel arriving after latchHoldLift stops performAskedLift before clearing
    const ctxLateCancel = makeSources();
    await keepUnknownEffects({ trees: ctxLateCancel.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    ctxLateCancel.findAllByTenantIdAndRootExecutionId.mockResolvedValue([row]);
    ctxLateCancel.findByKey.mockResolvedValue(row);
    ctxLateCancel.latchHoldLift.mockImplementationOnce(async () => {
      await ctxLateCancel.trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, "cancel");
      return { ...TREE.hold, liftAt: NOW };
    });
    const lateCancelled = await callsAskedAgain(ctxLateCancel.sources, makeLooked());
    expect(lateCancelled.isLifted).toBe(false);
    expect(ctxLateCancel.clearFrameworkHold).not.toHaveBeenCalled();
    expect(ctxLateCancel.statusHistory).not.toHaveBeenCalled();

    // beforeClear rejects when hold disappears, changes epoch, or is no longer left alone
    for (const [label, change] of [
      ["missing hold", { hold: undefined }],
      ["different epoch", { hold: { ...TREE.hold, holdEpoch: 99 } }],
      ["intervening cancel", { cancel: true }],
    ] as const) {
      const ctxGuard = makeSources();
      await keepUnknownEffects({ trees: ctxGuard.trees, tree: TREE }, "root-1", [
        { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
      ]);
      ctxGuard.findAllByTenantIdAndRootExecutionId.mockResolvedValue([row]);
      ctxGuard.findByKey.mockResolvedValue(row);
      ctxGuard.pauseOf
        .mockResolvedValueOnce({ hold: TREE.hold })
        .mockImplementationOnce(async () => {
          if ("cancel" in change) {
            await ctxGuard.trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, "cancel");
            return { hold: TREE.hold };
          }
          return { hold: change.hold };
        });
      ctxGuard.statusHistory
        .mockResolvedValueOnce([])
        .mockResolvedValueOnce([
          { seq: 1, trigger: StatusTrigger.LiftHold, actor: HOLD_POLICY_ACTOR },
        ]);
      const guarded = await callsAskedAgain(ctxGuard.sources, makeLooked());
      expect(guarded.isLifted, label).toBe(false);
      expect(ctxGuard.clearFrameworkHold, label).not.toHaveBeenCalled();
      expect(
        await askLiftedOf({ trees: ctxGuard.trees, tree: TREE }, TREE.hold.holdEpoch),
      ).toBeUndefined();
    }

    // Finish lift with policy history -> marks ask lifted; reason matches
    const ctxPol = makeSources();
    await keepUnknownEffects({ trees: ctxPol.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    ctxPol.findAllByTenantIdAndRootExecutionId.mockResolvedValue([row]);
    ctxPol.findByKey.mockResolvedValue(row);
    ctxPol.statusHistory
      .mockResolvedValueOnce([])
      .mockResolvedValueOnce([
        { seq: 1, trigger: StatusTrigger.LiftHold, actor: HOLD_POLICY_ACTOR },
      ]);
    await callsAskedAgain(ctxPol.sources, makeLooked());
    expect(ctxPol.clearFrameworkHold).toHaveBeenCalledWith(
      expect.anything(),
      expect.objectContaining({
        reason: "auto-lift: its outbound calls are asked about",
      }),
      expect.anything(),
    );
    expect(await askLiftedOf({ trees: ctxPol.trees, tree: TREE }, TREE.hold.holdEpoch)).toEqual({
      heldAt: TREE.hold.heldAt,
      holdEpoch: TREE.hold.holdEpoch,
    });

    // keptAsk failure stops performAskedLift before latching
    const ctxKeepFail = makeSources();
    await keepUnknownEffects({ trees: ctxKeepFail.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    ctxKeepFail.findAllByTenantIdAndRootExecutionId.mockResolvedValue([row]);
    ctxKeepFail.findByKey.mockResolvedValue(row);
    const origSaveIfAbsent = ctxKeepFail.trees.saveIfAbsentInTree.bind(ctxKeepFail.trees);
    ctxKeepFail.trees.saveIfAbsentInTree = (t, k, v) =>
      k.startsWith("@agboss/call-asked/") ? Promise.resolve(false) : origSaveIfAbsent(t, k, v);
    const keepFailed = await callsAskedAgain(ctxKeepFail.sources, makeLooked());
    expect(keepFailed.isLifted).toBe(false);
    expect(ctxKeepFail.latchHoldLift).not.toHaveBeenCalled();

    // outcome === "unknown" does not mark ask lifted
    const ctxUnknown = makeSources();
    await keepUnknownEffects({ trees: ctxUnknown.trees, tree: TREE }, "root-1", [
      { name: "a", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    ctxUnknown.findAllByTenantIdAndRootExecutionId.mockResolvedValue([row]);
    ctxUnknown.findByKey.mockResolvedValue(row);
    ctxUnknown.statusHistory.mockResolvedValue([]);
    await callsAskedAgain(ctxUnknown.sources, makeLooked());
    expect(
      await askLiftedOf({ trees: ctxUnknown.trees, tree: TREE }, TREE.hold.holdEpoch),
    ).toBeUndefined();
  });
});

describe("hold-policy-look edge branches", () => {
  it("keeps nothing when planHoldAction is absent, and skips retry when escalation is disabled", async () => {
    const ctx = makeSources();
    (ctx.sources.infrastructure.executionLeases as { planHoldAction?: unknown }).planHoldAction =
      undefined;
    const tree: HeldTree = {
      ...TREE,
      hold: { ...TREE.hold, reason: HoldReason.NoCompatibleBuild },
    };
    ctx.listHeldTrees.mockResolvedValue({ items: [tree] });
    (ctx.sources.workflows as Map<string, HoldPolicyWorkflow>).set(
      "wf",
      asFixture<HoldPolicyWorkflow>({
        holdPolicy: {
          [HoldReason.NoCompatibleBuild]: { autoLift: false, escalation: false },
        },
        probe: vi.fn(),
        channelOf: vi.fn(),
        cancel: vi.fn(),
      }),
    );
    const look = holdPolicyLookOf(ctx.sources);
    await expect(look.run()).resolves.toBeUndefined();
    expect(ctx.log.error).not.toHaveBeenCalled();

    // With planHoldAction present and escalation disabled (autoLift off, no ttl), nextActionAt is null (not a retry instant)
    const ctxNoEsc = makeSources();
    ctxNoEsc.listHeldTrees.mockResolvedValue({ items: [tree] });
    (ctxNoEsc.sources.workflows as Map<string, HoldPolicyWorkflow>).set(
      "wf",
      asFixture<HoldPolicyWorkflow>({
        holdPolicy: {
          [HoldReason.NoCompatibleBuild]: { autoLift: false, escalation: false },
        },
        probe: vi.fn(),
        channelOf: vi.fn(),
        cancel: vi.fn(),
      }),
    );
    await holdPolicyLookOf(ctxNoEsc.sources).run();
    expect(ctxNoEsc.planHoldAction).toHaveBeenCalledWith(tree, {
      holdEpoch: tree.hold.holdEpoch,
      at: null,
    });
  });

  it("wires onLiftOf into escalation notices for holds with unknown effects", async () => {
    const ctx = makeSources();
    await keepUnknownEffects({ trees: ctx.trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "k-1", executionId: "root-1" },
    ]);
    ctx.findByKey.mockResolvedValue(callRow({ idempotencyKey: "k-1" }));
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([callRow({ idempotencyKey: "k-1" })]);
    const sent: { recommendedAction?: string }[] = [];
    const send = vi.fn((ask: { input: { recommendedAction?: string } }) => {
      sent.push(ask.input);
      return Promise.resolve({ cancelled: true });
    });
    class NoticeChannel {
      readonly name = "NoticeChannel";
    }
    (ctx.sources.workflows as Map<string, HoldPolicyWorkflow>).set(
      "wf",
      asFixture<HoldPolicyWorkflow>({
        holdPolicy: {
          [HoldReason.EffectOutcomeUnknown]: {
            escalation: { enabled: true, channel: NoticeChannel },
          },
        },
        probe: vi.fn(),
        channelOf: () => ({ send }),
        cancel: vi.fn(),
      }),
    );
    await holdPolicyLookOf(ctx.sources).run();
    expect(sent).toHaveLength(1);
    expect(sent[0]?.recommendedAction).toContain(
      "After that the execution goes on from where it stopped",
    );

    // with a pending cancel request, onLiftOf returns "cancels" instead of "continues" (undefined would fall through to continues)
    const ctxCancel = makeSources();
    await keepUnknownEffects({ trees: ctxCancel.trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "k-1", executionId: "root-1" },
    ]);
    await ctxCancel.trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, "cancel");
    ctxCancel.findByKey.mockResolvedValue(callRow({ idempotencyKey: "k-1" }));
    ctxCancel.findAllByTenantIdAndRootExecutionId.mockResolvedValue([
      callRow({ idempotencyKey: "k-1" }),
    ]);
    const sentCancel: { recommendedAction?: string }[] = [];
    const sendCancel = vi.fn((ask: { input: { recommendedAction?: string } }) => {
      sentCancel.push(ask.input);
      return Promise.resolve({ cancelled: true });
    });
    (ctxCancel.sources.workflows as Map<string, HoldPolicyWorkflow>).set(
      "wf",
      asFixture<HoldPolicyWorkflow>({
        holdPolicy: {
          [HoldReason.EffectOutcomeUnknown]: {
            escalation: { enabled: true, channel: NoticeChannel },
          },
        },
        probe: vi.fn(),
        channelOf: () => ({ send: sendCancel }),
        cancel: vi.fn(),
      }),
    );
    await holdPolicyLookOf(ctxCancel.sources).run();
    expect(sentCancel).toHaveLength(1);
    expect(sentCancel[0]?.recommendedAction).not.toContain(
      "After that the execution goes on from where it stopped",
    );
  });

  it("postpones due failing trees, ignores future/unset ones, and logs when postponing fails", async () => {
    const due: HeldTree = {
      ...TREE,
      nextActionAt: NOW,
      hold: { ...TREE.hold, reason: HoldReason.NoCompatibleBuild },
    };
    const future: HeldTree = {
      ...TREE,
      rootExecutionId: "root-future",
      nextActionAt: NOW + TTL_RETRY_AFTER + 1000,
      hold: { ...TREE.hold, reason: HoldReason.NoCompatibleBuild },
    };
    const unset: HeldTree = {
      ...TREE,
      rootExecutionId: "root-unset",
      nextActionAt: undefined,
      hold: { ...TREE.hold, reason: HoldReason.NoCompatibleBuild },
    };
    const ctx = makeSources();
    ctx.listHeldTrees.mockResolvedValue({ items: [due, future, unset] });
    ctx.findByTenantIdAndRunId.mockRejectedValue(new Error("db down"));
    ctx.planHoldAction.mockRejectedValueOnce(new Error("write failed"));
    const look = holdPolicyLookOf(ctx.sources);
    await look.run();
    expect(ctx.planHoldAction).toHaveBeenCalledTimes(1);
    expect(ctx.planHoldAction).toHaveBeenCalledWith(due, {
      holdEpoch: due.hold.holdEpoch,
      at: NOW + TTL_RETRY_AFTER,
    });
    expect(ctx.log.warn).toHaveBeenCalledWith(
      "hold.policy-failed",
      expect.stringContaining("the next look at held execution root-1 could not be kept"),
      expect.objectContaining({ executionId: "root-1" }),
    );
  });

  it("stops the tick after callsSettledLifted or callsAskedAgain lifts the tree", async () => {
    const ctx = makeSources();
    await keepUnknownEffects({ trees: ctx.trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    const done = callRow({ idempotencyKey: "k-1", status: OutboundCallStatus.Completed });
    ctx.findByKey.mockResolvedValue(done);
    ctx.findAllByTenantIdAndRootExecutionId.mockResolvedValue([done]);
    ctx.planHoldAction.mockClear();
    await holdPolicyLookOf(ctx.sources).run();
    expect(ctx.clearFrameworkHold).toHaveBeenCalledTimes(1);
    expect(ctx.planHoldAction).not.toHaveBeenCalled();

    const ctxAsk = makeSources();
    await keepUnknownEffects({ trees: ctxAsk.trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "k-1", executionId: "root-1", isAskable: true },
    ]);
    const pending = callRow({
      idempotencyKey: "k-1",
      attemptStartedAt: new Date(NOW - minutes(20)).toISOString(),
    });
    ctxAsk.findByKey.mockResolvedValue(pending);
    ctxAsk.findAllByTenantIdAndRootExecutionId.mockResolvedValue([pending]);
    ctxAsk.planHoldAction.mockClear();
    await holdPolicyLookOf(ctxAsk.sources).run();
    expect(ctxAsk.latchHoldLift).toHaveBeenCalledTimes(1);
    expect(ctxAsk.planHoldAction).not.toHaveBeenCalled();
  });
});
