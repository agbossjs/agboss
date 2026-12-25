/**
 * #508 re-review MEDIUM5 — the outbound-call contract's races catch a store that is not atomic: a
 * SELECT-then-UPDATE port (the fenced read, the network, a write keyed by row only), alone or
 * serialized per lease row (as `SELECT … FROM execution_leases FOR UPDATE` would), fails them — a
 * business key's one row is moved under two leases, which no lease lock serializes — while the
 * core's in-memory store passes them. A `leaseStateOf` that reads, then closes in a second step,
 * failed its race with a late renewal before #534; since then the lease store refuses a renewal
 * past the expiry, so an expired lease stays expired until a take, and it passes both races.
 */
import { describe, expect, it } from "vitest";
import { OutboundCallLeaseState } from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { pendingOutboundCallOf } from "../../src/infrastructure/fenced-effect-key.js";
import { stepIdentityOf } from "../../src/infrastructure/step-rows.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import type { EffectKey } from "../../src/infrastructure/fenced-effect.repository.js";
import { endedOf, isInState, withoutEnd } from "../../src/infrastructure/outbound-call-changes.js";
import {
  OutboundCallStatus,
  type OutboundCallClaim,
  type OutboundCallLease,
  type OutboundCallFailure,
  type OutboundCallIntent,
  type OutboundCallRecord,
  type OutboundCallState,
} from "../../src/infrastructure/outbound-call.repository.js";
import { InMemoryOutboundCallRepository } from "../../src/infrastructure/in-memory-outbound-call.repository.js";
import { outboundLeaseRaceCases } from "../../src/testing/contracts/outbound-call-lease.cases.js";
import { outboundRaceCases } from "../../src/testing/contracts/outbound-call-race.cases.js";
import { outboundTwoLeasesCases } from "../../src/testing/contracts/step-of-two-leases.cases.js";
import type { OutboundCallTarget } from "../../src/testing/contracts/index.js";
import { withTarget } from "../../src/testing/contracts/instance-context.js";
import { inMemoryTarget, type StoreFactory } from "./contracts/store-kinds.js";

/** One real millisecond: the gap a network round trip leaves between a read and a write. */
const roundTrip = () => new Promise((resolve) => setTimeout(resolve, 1));

/** A per-lease mutex: what a lock on the lease row serializes — one lease, never one intent. */
function leaseLock(): <T>(key: EffectKey, work: () => Promise<T>) => Promise<T> {
  const locks = new Map<string, Promise<unknown>>();
  return <T>(key: EffectKey, work: () => Promise<T>): Promise<T> => {
    const id = `${key.tenantId}/${key.leaseExecutionId}`;
    const next = (locks.get(id) ?? Promise.resolve()).then(work, work);
    locks.set(
      id,
      next.catch(() => undefined),
    );
    return next;
  };
}

type Lock = <T>(key: EffectKey, work: () => Promise<T>) => Promise<T>;

/** A store that reads fenced, waits, then writes by row — no state, no fence at the write. */
const naive =
  (lock: Lock): StoreFactory<OutboundCallTarget> =>
  (seam) => {
    const leases = new InMemoryExecutionLeaseRepository(
      seam.storeClock,
      seam.application,
      seam.database,
    );
    const rows = seam.database.outboundCalls;
    const endedAt = () => seam.storeClock.now().toISOString();
    class CheckThenWrite extends InMemoryOutboundCallRepository {
      #written(
        key: EffectKey,
        change: (found: OutboundCallRecord) => OutboundCallRecord | undefined,
      ): Promise<boolean> {
        return lock(key, async () => {
          const found = await this.findByKey(key);
          await roundTrip();
          const changed = found === undefined ? undefined : change(found);
          if (changed === undefined) return false;
          await roundTrip();
          rows.set(stepIdentityOf(key), { ...changed, token: key.token });
          return true;
        });
      }

      override markPending(key: EffectKey, expected: OutboundCallState, claim: OutboundCallClaim) {
        return this.#written(key, (found) =>
          isInState(found, expected)
            ? { ...withoutEnd(found), status: OutboundCallStatus.Pending, ...claim }
            : undefined,
        );
      }

      override markCompleted(key: EffectKey, owner: string, result: string) {
        const ending = { status: OutboundCallStatus.Completed, result } as const;
        return this.#written(key, (found) => endedOf(found, owner, ending, endedAt()));
      }

      override markFailed(key: EffectKey, owner: string, failure: OutboundCallFailure) {
        const ending = { status: OutboundCallStatus.Failed, failure } as const;
        return this.#written(key, (found) => endedOf(found, owner, ending, endedAt()));
      }
    }
    return { calls: new CheckThenWrite(seam.storeClock, seam.database, leases), leases };
  };

/**
 * A store whose `leaseStateOf` is a SELECT, a round trip, then the close as a conditional UPDATE —
 * `LeaseClosed` whatever the UPDATE matched: a renewal landing between them is missed.
 */
const naiveLeaseState: StoreFactory<OutboundCallTarget> = (seam) => {
  const leases = new InMemoryExecutionLeaseRepository(
    seam.storeClock,
    seam.application,
    seam.database,
  );
  const rows = seam.database.executionLeases;
  class SelectThenUpdate extends InMemoryOutboundCallRepository {
    override async leaseStateOf({ tenantId, leaseExecutionId, token }: OutboundCallLease) {
      const key = treeKeyOf(tenantId, leaseExecutionId);
      const read = rows.get(key);
      if (read === undefined || read.released || read.lease.token !== token)
        return OutboundCallLeaseState.Ended;
      if (read.lease.expiresAt > seam.storeClock.now()) return OutboundCallLeaseState.Live;
      await roundTrip();
      const row = rows.get(key);
      const isStillExpired =
        row !== undefined &&
        !row.released &&
        row.lease.token === token &&
        row.lease.expiresAt <= seam.storeClock.now();
      if (isStillExpired) rows.set(key, { ...row, released: true });
      return OutboundCallLeaseState.LeaseClosed;
    }
  }
  return { calls: new SelectThenUpdate(seam.storeClock, seam.database, leases), leases };
};

const unlocked: Lock = (_key, work) => work();

const core: StoreFactory<OutboundCallTarget> = (seam) => {
  const leases = new InMemoryExecutionLeaseRepository(
    seam.storeClock,
    seam.application,
    seam.database,
  );
  return {
    calls: new InMemoryOutboundCallRepository(seam.storeClock, seam.database, leases),
    leases,
  };
};

/** A store that looks for the step, waits, then records: `lock` serializes the callers of one lease. */
const naiveSave =
  (lock: Lock): StoreFactory<OutboundCallTarget> =>
  (seam) => {
    const leases = new InMemoryExecutionLeaseRepository(
      seam.storeClock,
      seam.application,
      seam.database,
    );
    const rows = seam.database.outboundCalls;
    class LookThenSave extends InMemoryOutboundCallRepository {
      override saveIfAbsent(key: EffectKey, intent: OutboundCallIntent) {
        return lock(key, async () => {
          const found = await this.findByKey(key);
          await roundTrip();
          if (found !== undefined) return false;
          rows.set(stepIdentityOf(key), pendingOutboundCallOf(key, intent, seam.storeClock.now()));
          return true;
        });
      }
    }
    return { calls: new LookThenSave(seam.storeClock, seam.database, leases), leases };
  };

/** Whether the race case named like `pattern` fails on the stores `make` builds. */
async function failsOn(make: StoreFactory<OutboundCallTarget>, pattern: RegExp): Promise<boolean> {
  const cases = [
    ...outboundRaceCases().cases,
    ...outboundLeaseRaceCases().cases,
    ...outboundTwoLeasesCases().cases,
  ];
  const race = cases.find((contractCase) => pattern.test(contractCase.name));
  if (race === undefined) throw new Error(`no race case like ${String(pattern)}`);
  return withTarget(inMemoryTarget(make), race.run)().then(
    () => false,
    () => true,
  );
}

const CROSS_LEASE = [
  /its attempt's markCompleted under one lease/u,
  /a new attempt's claim under one lease/u,
];
/** #1868: one step recorded under two leases. */
const TWO_LEASES = /two leases on two instances recording one step/u;
const LIVENESS = [
  /leaseStateOf of an expired lease racing its holder's renewal/u,
  /leaseStateOf of an expired lease racing another instance's take/u,
];
const ONE_LEASE = [
  /two instances moving one pending intent/u,
  /markCompleted of an attempt racing/u,
  /markFailed of an attempt racing/u,
  /a write racing its lease's release/u,
];

describe("#508 re-review MEDIUM5: the races fail every store that is not atomic", () => {
  it("a check-then-write store fails every race — the takeover race by its order, the cross-lease ones by their one row", async () => {
    for (const pattern of [...ONE_LEASE, ...CROSS_LEASE])
      expect({ pattern, fails: await failsOn(naive(unlocked), pattern) }).toEqual({
        pattern,
        fails: true,
      });
  });

  it("a check-then-write store serialized per lease row fails the cross-lease races: two leases, one business key's row", async () => {
    for (const pattern of CROSS_LEASE)
      expect({ pattern, fails: await failsOn(naive(leaseLock()), pattern) }).toEqual({
        pattern,
        fails: true,
      });
  });

  it("#534: a leaseStateOf that is a SELECT, a round trip, then a conditional UPDATE no longer loses either race — the lease store refuses a renewal past the expiry, so an expired lease stays expired until a take, which the UPDATE's condition excludes", async () => {
    for (const pattern of LIVENESS)
      expect({ pattern, fails: await failsOn(naiveLeaseState, pattern) }).toEqual({
        pattern,
        fails: false,
      });
  });

  it("#1868: a look-then-record store, serialized per lease or not, records one step's call twice under two leases", async () => {
    for (const lock of [unlocked, leaseLock()])
      expect(await failsOn(naiveSave(lock), TWO_LEASES)).toBe(true);
  });

  it("the core's in-memory store passes every one of them", async () => {
    for (const pattern of [...ONE_LEASE, ...CROSS_LEASE, ...LIVENESS, TWO_LEASES])
      expect({ pattern, fails: await failsOn(core, pattern) }).toEqual({ pattern, fails: false });
  });
});
