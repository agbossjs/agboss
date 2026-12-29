/**
 * #1609: a pod of the fault suite that is not to be timed (`UNTIMED_CONTRACTS`) loses the time limit of its store calls and
 * nothing else. A store's own timeout is still an unknown outcome: the tree is handed over, never failed, as in production.
 */
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { leaseScope } from "../../src/app/lease-scope.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { ExecutionLeaseLostError, StoreOutcomeSource } from "../../src/index.js";
import {
  BOUNDED_CONTRACTS,
  boundedContractOf,
  UNTIMED_CONTRACTS,
} from "../../src/infrastructure/contracts.js";
import { InMemoryExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { untimeStoreCalls } from "../../src/testing/faults/untimed-pod.js";
import { hours, seconds } from "../../src/units/index.js";
import { boundedOver, heldLease, outcomeOf, rejectWith } from "./fixtures/bound-stubs.js";
import { settledFlag } from "./fixtures/store-bound-helpers.js";

abstract class Kv {
  abstract get(): Promise<string>;
}
class MemoryKv extends Kv {
  constructor(private readonly answer: () => Promise<string>) {
    super();
  }
  get(): Promise<string> {
    return this.answer();
  }
}

/** What MongoDB answers when a killed pod's transaction still holds the lock: the driver's own limit. */
const ownTimeout = () =>
  new StoreError.CallTimeout({
    ...{ store: "Kv", operation: "get", timeout: seconds(15) },
    source: StoreOutcomeSource.Command,
  });

beforeEach(() => {
  UNTIMED_CONTRACTS.add(Kv);
});
afterEach(() => {
  UNTIMED_CONTRACTS.clear();
});

describe("#1609: a store whose calls are not timed", () => {
  it("a leased call the store itself gave up on hands the tree over, and is reported", async () => {
    const { store, reported } = boundedOver(Kv, new MemoryKv(() => rejectWith(ownTimeout())));
    const { lease, abandoned } = heldLease(seconds(20));

    const outcome = await leaseScope(lease, () => outcomeOf(store.get()));

    expect(outcome).toBeInstanceOf(ExecutionLeaseLostError);
    expect(abandoned).toHaveLength(1);
    expect(abandoned[0]).toBeInstanceOf(StoreError.CallTimeout);
    expect(reported.warned).toEqual(["store.call-timeout", "store.outcome-unknown"]);
  });

  it("a call that does not answer waits past its bound and the loss of its lease; the late answer is the caller's", async () => {
    let answer: (value: string) => void = () => undefined;
    const { store, clock, reported } = boundedOver(
      Kv,
      new MemoryKv(() => new Promise<string>((resolve) => (answer = resolve))),
    );
    const { lease, abandoned } = heldLease(seconds(20));
    const loss = new AbortController();
    const call = leaseScope({ ...lease, signal: loss.signal }, () => store.get());
    const isSettled = settledFlag(call);

    await clock.advance(hours(1));
    loss.abort(new Error("the lease is another's"));
    await clock.advance(hours(1));
    expect(isSettled()).toBe(false);

    answer("late");
    expect(await call).toBe("late");
    expect({ abandoned, ...reported }).toEqual({ abandoned: [], warned: [], counted: [] });
  });

  it("untimeStoreCalls: every bounded contract, each still behind its guard", () => {
    untimeStoreCalls();

    expect(UNTIMED_CONTRACTS).toEqual(new Set([Kv, ...BOUNDED_CONTRACTS]));
    expect(BOUNDED_CONTRACTS.size).toBeGreaterThan(10);
    expect(boundedContractOf(InMemoryExecutionRecordRepository)).toBeDefined();
  });
});
