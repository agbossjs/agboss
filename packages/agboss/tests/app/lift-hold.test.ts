/**
 * #1458 AC9 and fault scenario 2: the time a hold took does not count. Thirty approvals are held for two hours
 * and forty minutes and the deadline of seventeen of them passes meanwhile; the operator lifts the hold: none
 * expires, each of the seventeen has the thirty minutes it had left and its reminder moved with it. A lift whose
 * instance dies after shifting half the open pauses and is retried finishes without double-shifting or expiring
 * any pause, and shifts them by the very `liftAt` the first attempt latched — never by the downtime between.
 */
import { describe, expect, it } from "vitest";
import { listHeldIn, type HoldSurface } from "../../src/app/hold-commands.js";
import { cancelHeldIn, liftHeldIn, liftedTree } from "../../src/app/hold-changes.js";
import { HeldChangeOutcome } from "../../src/app/hold-types.js";
import { StoreClock, StoreTimeSource } from "../../src/infrastructure/clock.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryPausedExecutionRepository } from "../../src/infrastructure/in-memory-paused-execution.repository.js";
import { holdShiftChange } from "../../src/infrastructure/pause-hold-shift.js";
import { PauseExpiryBound, PauseStatus } from "../../src/infrastructure/pause-record.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { pauseOf } from "../../src/testing/contracts/paused-execution-data.js";
import { applicationOn } from "../infrastructure/contracts/store-kinds.js";

const MINUTE = 60_000;
const T0 = new Date("2026-01-05T09:00:00.000Z").getTime();
const TREE = { tenantId: "default", rootExecutionId: "run-1" };

/** A clock the test moves. */
const clock = { at: T0, now: () => new Date(clock.at) };

function surfaceOf(wrap?: (pauses: InMemoryPausedExecutionRepository) => HoldSurface["pauses"]) {
  const database = new InMemoryDatabase();
  const leases = new InMemoryExecutionLeaseRepository(
    new StoreClock(StoreTimeSource.Test, clock),
    applicationOn(":memory:"),
    database,
  );
  const pauses = new InMemoryPausedExecutionRepository();
  const records = {
    findByTenantIdAndRunId: () => Promise.resolve({ threadId: "thread-1" } as never),
    findOpenRootsByThread: () => Promise.resolve([{ runId: "run-1" } as never]),
  };
  const surface: HoldSurface = {
    leases,
    pauses: wrap?.(pauses) ?? pauses,
    trees: new InMemoryExecutionTreeRepository(database),
    records,
    clock,
  };
  return { surface, leases, pauses };
}

/** A pending pause that expires `left` minutes after the hold began, reminded `remind` minutes after it began. */
const pendingOf = (
  n: number,
  left: number,
  remind: number | undefined,
  extra: Partial<PauseRecord> = {},
): PauseRecord => ({
  ...pauseOf(`pause-${String(n)}`, `run-1:clerk-agent:1:call-${String(n)}`),
  expiresAt: new Date(T0 + left * MINUTE),
  expiryBound: PauseExpiryBound.Pause,
  ...(remind === undefined ? {} : { remindAt: new Date(T0 + remind * MINUTE) }),
  ...extra,
});

describe("#1458 AC9: the time held does not count", () => {
  it("thirty approvals held 2 h 40 min, seventeen of them past their deadline meanwhile: none expires, each keeps the 30 minutes it had left, its reminder moves with it", async () => {
    const { surface, leases, pauses } = surfaceOf();
    // seventeen expire 30 minutes after the hold began (so 130 minutes before the lift); thirteen later than the lift
    for (let n = 0; n < 30; n += 1)
      await pauses.findOrCreateByStepKey(
        pendingOf(n, n < 17 ? 30 : 300 + n, n < 17 ? 10 : 200 + n),
      );
    await leases.raiseFrameworkHold(TREE, { reason: HoldReason.CheckpointUnreadable });
    clock.at = T0 + 160 * MINUTE;
    const held = await listHeldIn(surface);
    expect(held.items).toHaveLength(1);

    const { hold } = await leases.pauseOf(TREE);
    if (hold === undefined) throw new Error("the tree is held");
    const lifted = await liftedTree(surface, { ...TREE, hold });

    expect(lifted).toBe(true);
    const after = await pauses.findAllByTenantIdAndRootExecutionId("default", "run-1");
    expect(after).toHaveLength(30);
    for (const pause of after) {
      const n = Number(pause.pauseId.split("-")[1]);
      expect(pause.status).toBe(PauseStatus.Pending);
      // every deadline is 160 minutes later; the seventeen have the 30 minutes they had left, from the lift
      expect(pause.expiresAt?.getTime()).toBe(T0 + ((n < 17 ? 30 : 300 + n) + 160) * MINUTE);
      expect(pause.remindAt?.getTime()).toBe(T0 + ((n < 17 ? 10 : 200 + n) + 160) * MINUTE);
      expect(pause.shiftedHoldEpoch).toBe(1);
    }
    expect(
      after.filter((pause) => (pause.expiresAt?.getTime() ?? 0) > clock.now().getTime()),
    ).toHaveLength(30);
    expect((await leases.pauseOf(TREE)).hold).toBeUndefined();
  });

  const shift = { delta: 160 * MINUTE, heldAt: new Date(T0), holdEpoch: 1 };

  it("a pause already past its deadline when the hold began is not revived: only marked", () => {
    const expired = holdShiftChange(pendingOf(1, -5, undefined), shift)?.pause;

    expect(expired?.expiresAt?.getTime()).toBe(T0 - 5 * MINUTE);
    expect(expired?.shiftedHoldEpoch).toBe(1);
  });

  it("the run's deadline is never passed and a reminder the deadline overtakes is cleared", () => {
    const bounded = holdShiftChange(
      pendingOf(2, 60, 50, { boundAt: new Date(T0 + 100 * MINUTE) }),
      shift,
    )?.pause;

    expect(bounded?.expiresAt?.getTime()).toBe(T0 + 100 * MINUTE);
    expect(bounded?.remindAt).toBeUndefined();
  });

  it("the total wait moves by the time held", () => {
    const total = holdShiftChange(
      pendingOf(3, 60, undefined, { maxExpiresAt: new Date(T0 + 90 * MINUTE) }),
      shift,
    )?.pause;

    expect(total?.maxExpiresAt?.getTime()).toBe(T0 + 250 * MINUTE);
  });

  it("a deadline short of the run's moves by the time held; a pause without a deadline or a total wait gains neither", () => {
    const moved = holdShiftChange(
      pendingOf(4, 60, undefined, { boundAt: new Date(T0 + 500 * MINUTE) }),
      shift,
    )?.pause;
    const { expiresAt: _deadline, maxExpiresAt: _total, ...without } = pendingOf(5, 60, undefined);
    const open = holdShiftChange(
      { ...without, boundAt: new Date(T0 + 500 * MINUTE) },
      shift,
    )?.pause;

    expect(moved?.expiresAt?.getTime()).toBe(T0 + 220 * MINUTE);
    expect(open).toBeDefined();
    expect(Object.keys(open ?? {})).not.toContain("expiresAt");
    expect(Object.keys(open ?? {})).not.toContain("maxExpiresAt");
  });

  it("a pause already shifted for this epoch, and one that is not open, change nothing", () => {
    const shift = { delta: MINUTE, heldAt: new Date(T0), holdEpoch: 2 };

    expect(holdShiftChange(pendingOf(1, 30, 20, { shiftedHoldEpoch: 2 }), shift)).toBeUndefined();
    expect(holdShiftChange(pendingOf(1, 30, 20, { shiftedHoldEpoch: 3 }), shift)).toBeUndefined();
    expect(
      holdShiftChange(pendingOf(1, 30, 20, { status: PauseStatus.Resolved }), shift),
    ).toBeUndefined();
    expect(holdShiftChange(pendingOf(1, 30, 20, { shiftedHoldEpoch: 1 }), shift)).toBeDefined();
  });
});

describe("#1458 fault 2: the instance dies mid-lift after shifting half the open pauses", () => {
  it("the retry finishes without double-shifting or expiring any pause, over the lift_at the first attempt latched", async () => {
    clock.at = T0;
    let shifts = 0;
    let isCrashing = true;
    const { surface, leases, pauses } = surfaceOf(
      (store) =>
        new Proxy(store, {
          get(target, key) {
            if (key !== "shiftForHoldByTenantIdAndPauseId")
              return Reflect.get(target, key, target) as unknown;
            return async (...args: Parameters<typeof target.shiftForHoldByTenantIdAndPauseId>) => {
              if (isCrashing && shifts === 15) throw new Error("the instance died");
              const shifted = await target.shiftForHoldByTenantIdAndPauseId(...args);
              if (shifted !== undefined) shifts += 1;
              return shifted;
            };
          },
        }),
    );
    for (let n = 0; n < 30; n += 1) await pauses.findOrCreateByStepKey(pendingOf(n, 30 + n, 10));
    const hold = await leases.raiseFrameworkHold(TREE, { reason: HoldReason.RequiredInputMissing });
    clock.at = T0 + 160 * MINUTE;

    await expect(liftedTree(surface, { ...TREE, hold })).rejects.toThrow("the instance died");

    // half shifted, the hold still set with the lift's start latched
    const half = await pauses.findAllByTenantIdAndRootExecutionId("default", "run-1");
    expect(half.filter((pause) => pause.shiftedHoldEpoch === 1)).toHaveLength(15);
    const latched = (await leases.pauseOf(TREE)).hold;
    expect(latched?.liftAt).toBe(T0 + 160 * MINUTE);
    // the retry comes 40 minutes later: the downtime is nobody's
    clock.at = T0 + 200 * MINUTE;
    isCrashing = false;
    const { hold: again } = await leases.pauseOf(TREE);
    if (again === undefined) throw new Error("the hold stands until the lift ends");

    await liftedTree(surface, { ...TREE, hold: again });

    const done = await pauses.findAllByTenantIdAndRootExecutionId("default", "run-1");
    for (const pause of done) {
      const n = Number(pause.pauseId.split("-")[1]);
      expect(pause.expiresAt?.getTime()).toBe(T0 + (30 + n + 160) * MINUTE);
      expect(pause.shiftedHoldEpoch).toBe(1);
    }
    expect(shifts).toBe(30);
    expect((await leases.pauseOf(TREE)).hold).toBeUndefined();
  });
});

describe("#1458: the bulk commands", () => {
  it("a dry run changes nothing; liftHold lifts by reason and build; cancelHeld cancels through app.cancel and reports a blocked undo", async () => {
    clock.at = T0;
    const { surface, leases } = surfaceOf();
    await leases.raiseFrameworkHold(TREE, {
      reason: HoldReason.CheckpointUnreadable,
      heldByBuildId: "bad-build",
    });
    await leases.raiseFrameworkHold(
      { tenantId: "default", rootExecutionId: "run-2" },
      { reason: HoldReason.RequiredInputMissing, heldByBuildId: "good-build" },
    );

    const dry = await liftHeldIn(surface, { dryRun: true, heldByBuildId: "bad-build" });
    expect(dry).toMatchObject({ dryRun: true, matched: 1, changed: 1 });
    expect(dry.items[0]?.outcome).toBe(HeldChangeOutcome.Would);
    expect((await leases.pauseOf(TREE)).hold).toBeDefined();

    const blocked = await cancelHeldIn(surface, { reason: HoldReason.CheckpointUnreadable }, () =>
      Promise.reject(Object.assign(new Error("blocked"), { code: "execution.hold-undo-blocked" })),
    );
    expect(blocked.items[0]).toMatchObject({ outcome: HeldChangeOutcome.Failed });
    expect((await leases.pauseOf(TREE)).hold).toBeDefined();

    const lifted = await liftHeldIn(surface, {
      heldByBuildId: "bad-build",
      operatorReason: "rolled back",
    });
    expect(lifted).toMatchObject({ matched: 1, changed: 1, hasMore: false });
    expect((await leases.pauseOf(TREE)).hold).toBeUndefined();
    expect((await leases.pauseOf({ ...TREE, rootExecutionId: "run-2" })).hold).toBeDefined();
    expect((await listHeldIn(surface)).items.map((one) => one.executionId)).toEqual(["run-2"]);
  });
});
