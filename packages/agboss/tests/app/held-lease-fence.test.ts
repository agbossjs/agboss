import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { fencedRefusalOf } from "../../src/app/lease-lost.js";
import { fenceOf } from "../../src/flow/context/execution-fence.js";
/**
 * #471 — the held lease as `executionContext.fence` (internal now) reads it: its token and scope, `assertHeld()`
 * (local, no I/O; past `trustedUntil` it expires the lease first), `renewNow()` (a strict
 * renewal: confirmed → the after-renewal checks, anything else → lost), a fenced write stopping the
 * holder of its token, and the `yieldWhile` rule — the lease is yielded only while no other step of
 * the tree runs. Run against the in-memory and the SQLite lease store; the lease timers on a gated
 * clock (`LeaseGate`, what `leases.freeze` uses), so `trustedUntil` can pass without them.
 */
import { describe, expect, it } from "vitest";
import { executionLeasesOf, type HeldExecutionLease } from "../../src/app/execution-leases.js";
import { handedOverOf } from "../../src/app/handed-over.js";
import {
  ExecutionLeaseLostError,
  type ExecutionLease,
  type ExecutionLeaseRepository,
} from "../../src/index.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { SqliteExecutionLeaseRepository } from "../../src/infrastructure/sqlite/sqlite-execution-lease.repository.js";
import { LeaseGate } from "../../src/testing/leases.js";
import { OutboundCallLeaseState } from "../../src/infrastructure/execution-audit-log.repository.js";
import { type OutboundCallRepository } from "../../src/infrastructure/outbound-call.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { SqliteOutboundCallRepository } from "../../src/infrastructure/sqlite/sqlite-outbound-call.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import { EXECUTION_LEASE, LEASE_SAFETY_MARGIN } from "../../src/app/lease-fence.js";
import { storeTargets } from "../infrastructure/contracts/store-kinds.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { storeClockOf } from "../helpers/store-clock.js";

/** How long a lease just confirmed is trusted (#533): the store's 30 s, less the safety margin. */
const TRUSTED = EXECUTION_LEASE - LEASE_SAFETY_MARGIN;

const kinds = storeTargets<ExecutionLeaseRepository>(
  ({ clock, application, database }) =>
    new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database),
  ({ clock, application, connection }) =>
    new SqliteExecutionLeaseRepository(connection(), storeClockOf(clock), application),
);

const TREE = { tenantId: "acme:eu", rootExecutionId: "root:1" };

/** A store whose `renew` the test can make fail (a store that does not answer). */
class FlakyLeases {
  isDown = false;
  renewals = 0;

  constructor(readonly store: ExecutionLeaseRepository) {}

  wrap(): ExecutionLeaseRepository {
    const flaky = this.store;
    return Object.assign(Object.create(flaky) as ExecutionLeaseRepository, {
      renew: (lease: ExecutionLease, length: Milliseconds): Promise<Milliseconds | undefined> => {
        this.renewals += 1;
        return this.isDown ? Promise.reject(new Error("store down")) : flaky.renew(lease, length);
      },
    });
  }
}

/** The tree's lease on `store`, its timers on a gate the test holds closed (they never fire). */
async function heldOn(
  store: ExecutionLeaseRepository,
  clock: VirtualClock,
): Promise<{ readonly lease: HeldExecutionLease; readonly gate: LeaseGate }> {
  const gate = new LeaseGate();
  gate.close();
  const lease = await executionLeasesOf(store, gate.clockOf(clock), NO_LOSS).hold(
    TREE,
    undefined,
    TEST_TAKE,
  );
  return { lease, gate };
}

/** A lease store with the outbound-call store of its database (#508). */
interface LeasesAndCalls {
  readonly leases: ExecutionLeaseRepository;
  readonly calls: OutboundCallRepository;
}

const withCalls = storeTargets<LeasesAndCalls>(
  ({ clock, application, database }) => {
    const leases = new InMemoryExecutionLeaseRepository(storeClockOf(clock), application, database);
    return {
      leases,
      calls: new InMemoryOutboundCallRepository(storeClockOf(clock), database, leases),
    };
  },
  ({ clock, application, connection }) => ({
    leases: new SqliteExecutionLeaseRepository(connection(), storeClockOf(clock), application),
    calls: new SqliteOutboundCallRepository(connection(), storeClockOf(clock)),
  }),
);

describe.each(withCalls)(
  "#508: the held lease after an outbound call closed it ($name)",
  (target) => {
    it(
      "renewNow() at token N after leaseStateOf closed the expired lease: rejects lost and aborts the lease's signal",
      withTarget(target, async ({ clock, first, second }) => {
        const { lease } = await heldOn(first.leases, clock);
        await clock.advance(seconds(31));
        const { tenantId, rootExecutionId } = TREE;
        const closed = { tenantId, leaseExecutionId: rootExecutionId, token: lease.token ?? 0 };

        expect(await second.calls.leaseStateOf(closed)).toBe(OutboundCallLeaseState.LeaseClosed);
        await expect(lease.renewNow()).rejects.toThrow(ExecutionLeaseLostError);

        expect(lease.signal.aborted).toBe(true);
        expect(lease.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
        await lease.release();
      }),
    );
  },
);

describe.each(kinds)("#471: the held lease's fence ($name)", (target) => {
  it(
    "names its scope — each part encoded, one ':' — its tenant, execution and token 1",
    withTarget(target, async ({ clock, first }) => {
      const { lease } = await heldOn(first, clock);

      expect(lease.scopeKey).toBe("acme%3Aeu:root%3A1");
      expect(lease.tenantId).toBe("acme:eu");
      expect(lease.leaseExecutionId).toBe("root:1");
      expect(lease.token).toBe(1);
      expect(lease.isYielded).toBe(false);
      // #533: the time the store said is left, less the safety margin
      expect(lease.trustedUntil).toBe(clock.now().getTime() + TRUSTED);
      await lease.release();
    }),
  );

  it(
    "assertHeld() passes before trustedUntil and, at it, expires the lease first, then throws",
    withTarget(target, async ({ clock, first }) => {
      const { lease } = await heldOn(first, clock);

      await clock.advance(seconds(28.999));
      expect(() => {
        lease.assertHeld();
      }).not.toThrow();
      expect(lease.signal.aborted).toBe(false);
      await clock.advance(seconds(0.001));

      expect(() => {
        lease.assertHeld();
      }).toThrow(ExecutionLeaseLostError);
      expect(lease.signal.aborted).toBe(true);
      expect(lease.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
      await lease.release();
    }),
  );

  it(
    "renewNow() renews in the store, moves trustedUntil on and runs the after-renewal checks",
    withTarget(target, async ({ clock, first }) => {
      const { lease } = await heldOn(first, clock);
      const checks: string[] = [];
      lease.afterEachRenewal(() => {
        checks.push("cancel looked for");
        return Promise.resolve();
      });

      await clock.advance(seconds(20));
      await lease.renewNow();

      expect(checks).toEqual(["cancel looked for"]);
      expect(lease.trustedUntil).toBe(clock.now().getTime() + TRUSTED);
      await clock.advance(seconds(20));
      expect(() => {
        lease.assertHeld();
      }).not.toThrow();
      await lease.release();
    }),
  );

  it(
    "renewNow() on a transient store error aborts the lease and rejects: a hand-over, no check runs",
    withTarget(target, async ({ clock, first }) => {
      const flaky = new FlakyLeases(first);
      const { lease } = await heldOn(flaky.wrap(), clock);
      const checks: string[] = [];
      lease.afterEachRenewal(() => {
        checks.push("checked");
        return Promise.resolve();
      });
      flaky.isDown = true;

      await expect(lease.renewNow()).rejects.toThrow(ExecutionLeaseLostError);

      expect(lease.signal.aborted).toBe(true);
      expect(checks).toEqual([]);
      expect(flaky.renewals).toBe(1);
      await lease.release();
    }),
  );

  it(
    "renewNow() after another instance took the lease rejects: lost",
    withTarget(target, async ({ clock, first, second }) => {
      const { lease } = await heldOn(first, clock);
      await clock.advance(seconds(31));
      const other = await executionLeasesOf(second, clock, NO_LOSS).hold(
        TREE,
        undefined,
        TEST_TAKE,
      );

      await expect(lease.renewNow()).rejects.toThrow(ExecutionLeaseLostError);

      expect(other.token).toBe(2);
      await other.release();
      await lease.release();
    }),
  );

  it(
    "a fenced write of its token stops the holder with the fenced error; one of another token does not",
    withTarget(target, async ({ clock, first, second }) => {
      const { lease } = await heldOn(first, clock);
      await clock.advance(seconds(31));
      const other = await executionLeasesOf(second, clock, NO_LOSS).hold(
        TREE,
        undefined,
        TEST_TAKE,
      );

      const refusedNew = fencedRefusalOf({
        scopeKey: other.scopeKey,
        token: 3,
        observedToken: 4,
      });
      handedOverOf(refusedNew, undefined);
      expect(lease.signal.aborted).toBe(false);
      expect(other.signal.aborted).toBe(false);

      const refused = fencedRefusalOf({
        scopeKey: lease.scopeKey,
        token: 1,
        observedToken: 2,
      });
      const found = handedOverOf(new Error("the driver failed", { cause: refused }), undefined);

      expect(found).toBe(refused);
      expect(lease.signal.reason).toBe(refused);
      expect(other.signal.aborted).toBe(false);
      await other.release();
      await lease.release();
    }),
  );
});

describe.each(kinds)(
  "#471 / #333: yieldWhile yields only while no other step runs ($name)",
  (target) => {
    it(
      "a sibling step running keeps the lease in the store; once it leaves, the lease is yielded",
      withTarget(target, async ({ clock, first, second }) => {
        const { lease } = await heldOn(first, clock);
        const leave = await lease.enterStep();
        let release = (): void => undefined;
        const waiting = lease.yieldWhile(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        for (let tick = 0; tick < 10; tick += 1) await Promise.resolve();

        // the sibling still runs: nobody else gets the lease, the step's fence keeps its token
        expect(
          await second.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30)),
        ).toBeUndefined();
        expect(lease.token).toBe(1);
        expect(lease.isYielded).toBe(false);

        leave();
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setImmediate(resolve));
        expect(lease.isYielded).toBe(true);
        expect(lease.token).toBeUndefined();

        release();
        await waiting;
        expect(lease.isYielded).toBe(false);
        expect(lease.token).toBe(2);
        await lease.release();
      }),
    );

    it(
      "#484 s07: an undo is entered as a step — the yielded lease taken back first — even after an AfterStep stop, which refuses a step",
      withTarget(target, async ({ clock, first }) => {
        const { lease } = await heldOn(first, clock);
        const stop = new Error("stopped after the step");
        lease.stopAfterStep(stop);
        let release = (): void => undefined;
        const waiting = lease.yieldWhile(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setImmediate(resolve));
        expect(lease.isYielded).toBe(true);

        await expect(lease.enterStep()).rejects.toBe(stop);
        await expect(lease.enterStep({ isUndo: false })).rejects.toBe(stop);
        expect(lease.isYielded).toBe(true);
        const leave = await lease.enterStep({ isUndo: true });

        expect(lease.isYielded).toBe(false);
        expect(lease.token).toBe(2);
        leave();
        release();
        await waiting;
        await lease.release();
      }),
    );

    it(
      "a step that starts while the lease is yielded takes it back first, under a new token",
      withTarget(target, async ({ clock, first, second }) => {
        const { lease } = await heldOn(first, clock);
        let release = (): void => undefined;
        const waiting = lease.yieldWhile(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setImmediate(resolve));
        expect(lease.isYielded).toBe(true);

        const leave = await lease.enterStep();

        expect(lease.isYielded).toBe(false);
        expect(lease.token).toBe(2);
        expect(
          await second.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30)),
        ).toBeUndefined();
        leave();
        release();
        await waiting;
        expect(lease.isYielded).toBe(false);
        await lease.release();
      }),
    );

    it(
      "#516: a yielded lease is still the holder's — refused to another until it expires; a step that cannot take it back then is handed over",
      withTarget(target, async ({ clock, first, second }) => {
        const { lease } = await heldOn(first, clock);
        let release = (): void => undefined;
        const waiting = lease.yieldWhile(
          () =>
            new Promise<void>((resolve) => {
              release = resolve;
            }),
        );
        waiting.catch(() => undefined);
        for (let tick = 0; tick < 20; tick += 1)
          await new Promise((resolve) => setImmediate(resolve));
        const refused = await second.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
        // the holder frozen past the lease (its timers on the closed gate): the lease expires
        await clock.advance(seconds(31));
        const thief = await second.acquire(TREE.tenantId, TREE.rootExecutionId, seconds(30));
        expect(refused).toBeUndefined();
        expect(thief).toMatchObject({
          token: 2,
          takenOverFrom: { holderInstanceId: "instance-1", token: 1 },
        });

        await expect(lease.enterStep()).rejects.toThrow(
          "expired while it waited for remote children, or another instance took it",
        );
        expect(lease.signal.aborted).toBe(true);
        release();
        await lease.release();
      }),
    );
  },
);
