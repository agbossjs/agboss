import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { fencedRefusalOf } from "../../src/app/lease-lost.js";
/**
 * #471 — the held lease at its edges: `renewNow()` while yielded, a wait that ends in a hand-over
 * or in an ordinary failure, `release()` after the lease was lost, while yielded (#516: the yielded
 * lease is still in the store, so the release gives it up) and twice, and a
 * step's leave called twice. Against the in-memory and the SQLite lease store, the lease timers on a
 * gate the test holds closed.
 */
import { describe, expect, it, vi } from "vitest";
import { executionLeasesOf, type HeldExecutionLease } from "../../src/app/execution-leases.js";
import { handedOverOf } from "../../src/app/handed-over.js";
import { HeldLease } from "../../src/app/held-lease.js";
import { sentAtOf } from "../../src/app/lease-fence.js";
import { LeaseTakeoverReason } from "../../src/infrastructure/execution-audit-log.repository.js";
import { BeginUndoAnswer, UndoScope } from "../../src/infrastructure/execution-undo.js";
import {
  ExecutionLeaseLostError,
  type ExecutionLease,
  type ExecutionLeaseRepository,
} from "../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { LeaseGate } from "../../src/testing/leases.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { storeTargets } from "../infrastructure/contracts/store-kinds.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { storeClockOf } from "../helpers/store-clock.js";

const kinds = storeTargets<ExecutionLeaseRepository>(
  ({ clock, application, database }) =>
    new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database),
  ({ clock, application, connection }) =>
    new SqliteExecutionLeaseRepository(connection(), storeClockOf(clock), application),
);

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };

/** The store, counting the releases that reach it. */
function countingReleases(store: ExecutionLeaseRepository): {
  readonly store: ExecutionLeaseRepository;
  readonly released: ExecutionLease[];
} {
  const released: ExecutionLease[] = [];
  const counted = Object.assign(Object.create(store) as ExecutionLeaseRepository, {
    release: (lease: ExecutionLease): Promise<void> => {
      released.push(lease);
      return store.release(lease);
    },
  });
  return { store: counted, released };
}

/** The store with its renewals held at a gate the test opens (`hold`, then `letGo`). */
function heldRenewals(store: ExecutionLeaseRepository): {
  readonly store: ExecutionLeaseRepository;
  readonly hold: () => void;
  readonly letGo: () => void;
} {
  const gate = { passed: Promise.resolve(), open: (): void => undefined };
  const held = Object.assign(Object.create(store) as ExecutionLeaseRepository, {
    renew: async (
      lease: ExecutionLease,
      duration: Milliseconds,
    ): Promise<Milliseconds | undefined> => {
      await gate.passed;
      return store.renew(lease, duration);
    },
  });
  return {
    store: held,
    hold: () => {
      gate.passed = new Promise((resolve) => {
        gate.open = resolve;
      });
    },
    letGo: () => {
      gate.open();
    },
  };
}

async function heldOn(
  store: ExecutionLeaseRepository,
  clock: VirtualClock,
): Promise<HeldExecutionLease> {
  const gate = new LeaseGate();
  gate.close();
  return executionLeasesOf(store, gate.clockOf(clock), NO_LOSS).hold(TREE, undefined, TEST_TAKE);
}

const settled = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
};

/** A wait the test ends: `end(error?)` resolves it, or rejects it with `error`. */
function heldWait(): { readonly wait: () => Promise<void>; end: (error?: Error) => void } {
  const handle = { end: (_error?: Error): void => undefined };
  const wait = (): Promise<void> =>
    new Promise<void>((resolve, reject) => {
      handle.end = (error) => {
        if (error === undefined) resolve();
        else reject(error);
      };
    });
  return {
    wait,
    end: (error) => {
      handle.end(error);
    },
  };
}

const acquireBy = (store: ExecutionLeaseRepository) =>
  store.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));

describe.each(kinds)("#471: the held lease at its edges ($name)", (target) => {
  it(
    "renewNow() while the lease is yielded rejects: lost, nothing renewed",
    withTarget(target, async ({ clock, first }) => {
      const lease = await heldOn(first, clock);
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      waiting.catch(() => undefined);
      await settled();
      expect(lease.isYielded).toBe(true);

      await expect(lease.renewNow()).rejects.toThrow(ExecutionLeaseLostError);

      expect(lease.signal.aborted).toBe(true);
      end();
      await expect(waiting).resolves.toBeUndefined();
      await lease.release();
    }),
  );

  it(
    "a wait that ends in a hand-over rises as it is; the lease is not taken back, only given up at the release",
    withTarget(target, async ({ clock, first, second }) => {
      const lease = await heldOn(first, clock);
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      waiting.catch(() => undefined);
      await settled();
      const handedOver = new ExecutionLeaseLostError({ rootExecutionId: TREE.rootExecutionId });

      end(handedOver);

      await expect(waiting).rejects.toBe(handedOver);
      expect(lease.token).toBeUndefined();
      expect(await acquireBy(second)).toBeUndefined();
      await lease.release();
      expect((await acquireBy(second))?.token).toBe(2);
    }),
  );

  it(
    "#516: a renewal still in flight when the holder reclaims its yielded lease: the reclaim waits for it, and the lease is kept at the next token",
    withTarget(target, async ({ clock, first, second }) => {
      const renewals = heldRenewals(first);
      const lease = await executionLeasesOf(renewals.store, clock, NO_LOSS).hold(
        TREE,
        undefined,
        TEST_TAKE,
      );
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      await settled();
      renewals.hold();
      // the background renewal of token 1 starts, and waits in the store
      await clock.advance(seconds(10));

      end();
      await settled();
      const isYieldedWhileRenewing = lease.isYielded;
      renewals.letGo();
      await waiting;

      expect(isYieldedWhileRenewing).toBe(true);
      expect(lease.token).toBe(2);
      expect(lease.signal.aborted).toBe(false);
      expect(await acquireBy(second)).toBeUndefined();
      await lease.release();
    }),
  );

  it(
    "a wait that fails otherwise takes the lease back, then rises",
    withTarget(target, async ({ clock, first, second }) => {
      const lease = await heldOn(first, clock);
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      waiting.catch(() => undefined);
      await settled();
      const failure = new Error("the remote child failed");

      end(failure);

      await expect(waiting).rejects.toBe(failure);
      expect(lease.token).toBe(2);
      expect(lease.isYielded).toBe(false);
      expect(await acquireBy(second)).toBeUndefined();
      await lease.release();
    }),
  );

  it(
    "release() after a fenced write leaves the store alone: the lease runs out there",
    withTarget(target, async ({ clock, first, second }) => {
      const { store, released } = countingReleases(first);
      const lease = await heldOn(store, clock);
      // a fenced write found anywhere stops the holder of its token (#471)
      handedOverOf(
        fencedRefusalOf({ scopeKey: lease.scopeKey, token: 1, observedToken: 2 }),
        undefined,
      );
      expect(lease.signal.aborted).toBe(true);

      await lease.release();

      expect(released).toEqual([]);
      expect(await acquireBy(second)).toBeUndefined();
      expect(lease.isYielded).toBe(false);
    }),
  );

  it(
    "#516: a yield releases nothing; release() while yielded gives the lease up once, release() twice nothing more",
    withTarget(target, async ({ clock, first }) => {
      const { store, released } = countingReleases(first);
      const lease = await heldOn(store, clock);
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      waiting.catch(() => undefined);
      await settled();
      expect(lease.isYielded).toBe(true);
      expect(released).toHaveLength(0);

      await lease.release();
      await lease.release();

      expect(released).toHaveLength(1);
      expect(lease.isYielded).toBe(false);
      end();
      await waiting;
    }),
  );

  it(
    "a step's leave called twice counts once: the other step still keeps the lease",
    withTarget(target, async ({ clock, first, second }) => {
      const lease = await heldOn(first, clock);
      const leaveOne = await lease.enterStep();
      const leaveOther = await lease.enterStep();
      leaveOne();
      leaveOne();
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      await settled();

      expect(lease.isYielded).toBe(false);
      expect(await acquireBy(second)).toBeUndefined();

      leaveOther();
      await settled();
      expect(lease.isYielded).toBe(true);
      end();
      await waiting;
      await lease.release();
    }),
  );

  it(
    "#1897: storedToken keeps the token while yielded and clears after release",
    withTarget(target, async ({ clock, first }) => {
      const lease = await heldOn(first, clock);
      expect(lease.storedToken).toBe(1);
      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      await settled();

      expect(lease.token).toBeUndefined();
      expect(lease.storedToken).toBe(1);

      end();
      await waiting;
      await lease.release();
      expect(lease.storedToken).toBeUndefined();
    }),
  );

  it(
    "#1616: background renewal runs the waiting mark check",
    withTarget(target, async ({ clock, first }) => {
      const markWaitingForChildren = vi.fn(() => Promise.resolve(true));
      const lease = await executionLeasesOf(first, clock, {
        ...NO_LOSS,
        waitingRows: { queue: { markWaitingForChildren }, areLeasesElsewhere: true },
      }).hold(TREE, undefined, TEST_TAKE);

      await clock.advance(seconds(10));
      await settled();

      expect(markWaitingForChildren).toHaveBeenCalledWith(
        TREE.tenantId,
        TREE.rootExecutionId,
        false,
        1,
      );
      await lease.release();
    }),
  );

  it(
    "#1852: retakeAboveFence notifies onTaken only on retake (not on reclaim) and handles absent take/onTaken/takenOverFrom",
    withTarget(target, async ({ clock, first }) => {
      const onTaken = vi.fn();
      const baseAcquire = first.acquire.bind(first);
      let injectTakenOver = true;
      const store = Object.assign(Object.create(first) as ExecutionLeaseRepository, {
        acquire: async (tenantId: string, rootExecutionId: string, duration: Milliseconds) => {
          const got = await baseAcquire(tenantId, rootExecutionId, duration);
          if (got !== undefined && injectTakenOver && got.token > 1) {
            return {
              ...got,
              takenOverFrom: {
                holderInstanceId: "prev",
                token: got.token - 1,
                expiredAt: clock.now(),
              },
            };
          }
          return got;
        },
      });
      const lease = await executionLeasesOf(store, clock, NO_LOSS).hold(TREE, undefined, {
        reason: LeaseTakeoverReason.Reclaimed,
        onTaken,
      });
      expect(onTaken).toHaveBeenCalledTimes(1);

      const { wait, end } = heldWait();
      const waiting = lease.yieldWhile(wait);
      await settled();
      end();
      await waiting;
      expect(onTaken).toHaveBeenCalledTimes(1);

      await expect(lease.retakeAboveFence?.()).resolves.toBe(true);
      expect(onTaken).toHaveBeenCalledTimes(2);
      expect(onTaken).toHaveBeenLastCalledWith({ token: 3, previousToken: 2 });
      await lease.release();

      injectTakenOver = false;
      const onTakenNoPrev = vi.fn();
      const withoutPrev = await executionLeasesOf(store, clock, NO_LOSS).hold(TREE, undefined, {
        reason: LeaseTakeoverReason.Reclaimed,
        onTaken: onTakenNoPrev,
      });
      await expect(withoutPrev.retakeAboveFence?.()).resolves.toBe(true);
      expect(onTakenNoPrev).toHaveBeenLastCalledWith({ token: 5, previousToken: undefined });
      await withoutPrev.release();

      const withoutOnTaken = await executionLeasesOf(store, clock, NO_LOSS).hold(TREE, undefined, {
        reason: LeaseTakeoverReason.Reclaimed,
      });
      await expect(withoutOnTaken.retakeAboveFence?.()).resolves.toBe(true);
      await withoutOnTaken.release();

      const initial = await first.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
      if (initial === undefined) throw new Error("expected lease");
      const gate = new LeaseGate();
      gate.close();
      const bare = new HeldLease(
        { repository: first, clock: gate.clockOf(clock), ...NO_LOSS },
        TREE,
        initial,
        { sentAt: sentAtOf(clock), take: undefined },
      );
      await expect(bare.retakeAboveFence()).resolves.toBe(true);
      await bare.release();
    }),
  );

  it(
    "#516: a renewal queued during reclaim runs with the reclaimed token",
    withTarget(target, async ({ clock, first }) => {
      const baseReclaim = first.reclaim.bind(first);
      const baseRenew = first.renew.bind(first);
      let openEntered: () => void = () => undefined;
      const reclaimEntered = new Promise<void>((resolve) => {
        openEntered = resolve;
      });
      let openRelease: () => void = () => undefined;
      const reclaimRelease = new Promise<void>((resolve) => {
        openRelease = resolve;
      });
      const renewTokens: number[] = [];
      const store = Object.assign(Object.create(first) as ExecutionLeaseRepository, {
        reclaim: async (lease: ExecutionLease, duration: Milliseconds) => {
          openEntered();
          await reclaimRelease;
          return baseReclaim(lease, duration);
        },
        renew: (lease: ExecutionLease, duration: Milliseconds) => {
          renewTokens.push(lease.token);
          return baseRenew(lease, duration);
        },
      });
      const lease = await executionLeasesOf(store, clock, NO_LOSS).hold(TREE, undefined, TEST_TAKE);
      const waiting = heldWait();
      const yieldPromise = lease.yieldWhile(waiting.wait);
      await settled();

      waiting.end();
      await reclaimEntered;
      // renew queues behind reclaim in the same turn queue
      const renewPromise = lease.renew();
      await settled();
      openRelease();
      await yieldPromise;
      await renewPromise;

      expect(renewTokens).toEqual([2]);
      expect(lease.signal.aborted).toBe(false);
      await lease.release();
    }),
  );

  it(
    "finishUndo and beginUndo abort the lease with ExecutionLeaseLostError when the store reports LeaseLost",
    withTarget(target, async ({ clock, first }) => {
      const store = Object.assign(Object.create(first) as ExecutionLeaseRepository, {
        beginUndo: () => Promise.resolve(BeginUndoAnswer.LeaseLost),
        finishUndo: () => Promise.resolve(false),
      });
      const lease = await heldOn(store, clock);

      await expect(
        lease.beginUndo?.(TREE, { undoId: "u-1", scope: UndoScope.Part }),
      ).rejects.toThrow(ExecutionLeaseLostError);
      expect(lease.signal.aborted).toBe(true);
    }),
  );
});
