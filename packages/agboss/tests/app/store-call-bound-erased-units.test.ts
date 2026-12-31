/**
 * #928, #1689, #1850, #1878: unit tests for `lease-erased`, `confirmingRead`, `storeOutsideComponent`, `fronts`,
 * `guardOf` on dry-run overlays, `outages.saw` and `thrownByUserCode`.
 */
import { describe, expect, it, vi } from "vitest";
import { components, inComponent } from "../../src/app/component-scope.js";
import { DryRunScope, inDryRun, resolvedDryRun } from "../../src/app/dry-run-scope.js";
import {
  acquiredUnlessErased,
  freeNow,
  givenBack,
  unlessErased,
} from "../../src/app/lease-erased.js";
import { STORE_CALL_BOUND } from "../../src/app/lease-fence.js";
import { leaseReleases } from "../../src/app/lease-releases.js";
import { callScopeOf, confirmingRead, leaseScope } from "../../src/app/lease-scope.js";
import {
  boundedStoreOf,
  fronts,
  storeOutsideComponent,
  targetOf,
  type StoreCallParts,
} from "../../src/app/store-call-bound.js";
import { thrownByUserCode } from "../../src/app/store-call-outcome.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import {
  FencedEffectRepository,
  type EffectKey,
} from "../../src/infrastructure/fenced-effect.repository.js";
import type {
  ExecutionLease,
  ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import { isOfSlowWork } from "../../src/infrastructure/fenced-work-time.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { StoreOutcomeSource } from "../../src/infrastructure/store-call-timeout.js";
import { TreeGone } from "../../src/infrastructure/tree-gone.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { asFixture } from "../helpers/as-fixture.js";
import { heldLease, outcomeOf, silent } from "./fixtures/bound-stubs.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const LEASE = asFixture<ExecutionLease>({ ...TREE, token: 3 });
const LOST_LEASE = asFixture<ExecutionLease>({ ...TREE, token: 4, takenOverFrom: { token: 3 } });

const waitForRelease = (tree = TREE) => {
  const watch = leaseReleases.watch(treeKeyOf(tree.tenantId, tree.rootExecutionId));
  let isWoken = false;
  const done = watch.wait(
    (signal) =>
      new Promise<void>((resolve) => {
        signal.addEventListener(
          "abort",
          () => {
            isWoken = true;
            resolve();
          },
          { once: true },
        );
      }),
    undefined,
  );
  return {
    wasWoken: () => isWoken,
    stop: async () => {
      leaseReleases.notify(treeKeyOf(tree.tenantId, tree.rootExecutionId));
      await done;
      watch.close();
    },
  };
};

describe("#1689: lease-erased and confirmingRead", () => {
  it("confirmingRead clears the lease and marks the call as a renewal", async () => {
    const { lease } = heldLease(seconds(25));
    const inside = await leaseScope(lease, () =>
      confirmingRead(() => Promise.resolve(callScopeOf())),
    );
    expect(inside).toEqual({ lease: undefined, isRenewal: true });
  });

  it("givenBack releases, swallows release errors and wakes local waiters", async () => {
    const release = vi.fn(() => Promise.reject(new Error("release failed")));
    const repo = asFixture<Pick<ExecutionLeaseRepository, "release">>({ release });
    const waiter = waitForRelease();

    await givenBack(repo, TREE, LEASE);

    expect(release).toHaveBeenCalledWith(LEASE);
    expect(waiter.wasWoken()).toBe(true);
    await waiter.stop();
  });

  it("freeNow returns the value, turns Erased into undefined and rethrows other errors", async () => {
    expect(await freeNow(Promise.resolve(LEASE))).toBe(LEASE);
    const erased = await freeNow(
      Promise.reject<ExecutionLease>(new ExecutionError.Erased({ message: "gone" })),
    );
    expect(erased).toBeUndefined();
    const other = new Error("store down");
    await expect(freeNow(Promise.reject(other))).rejects.toBe(other);
  });

  it("acquiredUnlessErased returns the lease when present and passes confirmingRead to treeGoneOf", async () => {
    let scopeDuringCheck: ReturnType<typeof callScopeOf> | undefined;
    const treeGoneOf = vi.fn(async () => {
      scopeDuringCheck = callScopeOf();
      return Promise.resolve<TreeGone | undefined>(undefined);
    });
    const acquire = vi.fn(() => Promise.resolve<ExecutionLease | undefined>(LEASE));
    const release = vi.fn(() => Promise.resolve());
    const repo = asFixture<ExecutionLeaseRepository>({ treeGoneOf, acquire, release });
    const { lease } = heldLease(seconds(25));

    const got = await leaseScope(lease, () => acquiredUnlessErased(repo, TREE, seconds(10)));

    expect(got).toBe(LEASE);
    expect(treeGoneOf).toHaveBeenCalledWith({ tenantId: "acme", executionId: "root-1" });
    expect(scopeDuringCheck).toEqual({ lease: undefined, isRenewal: true });
    expect(release).not.toHaveBeenCalled();
  });

  it("acquiredUnlessErased releases and throws Erased naming the take when the tree is erased", async () => {
    const treeGoneOf = vi.fn(() => Promise.resolve(TreeGone.Erased));
    const acquire = vi.fn(() => Promise.resolve<ExecutionLease | undefined>(LEASE));
    const release = vi.fn(() => Promise.resolve());
    const repo = asFixture<ExecutionLeaseRepository>({ treeGoneOf, acquire, release });
    const waiter = waitForRelease();

    await expect(acquiredUnlessErased(repo, TREE, seconds(10))).rejects.toMatchObject({
      name: "ExecutionError.Erased",
      message: expect.stringContaining("the take of its lease"),
    });
    expect(release).toHaveBeenCalledWith(LEASE);
    expect(waiter.wasWoken()).toBe(true);
    await waiter.stop();

    acquire.mockResolvedValueOnce(undefined);
    release.mockClear();
    await expect(acquiredUnlessErased(repo, TREE, seconds(10))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
    expect(release).not.toHaveBeenCalled();

    acquire.mockRejectedValueOnce(new Error("acquire failed"));
    await expect(acquiredUnlessErased(repo, TREE, seconds(10))).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );
  });

  it("acquiredUnlessErased handles rejected mark reads and rejected acquires", async () => {
    const markError = new Error("mark unreadable");
    const acquireError = new Error("acquire failed");
    const treeGoneOf = vi.fn(() => Promise.reject<TreeGone>(markError));
    const acquire = vi.fn(() => Promise.resolve<ExecutionLease | undefined>(LEASE));
    const release = vi.fn(() => Promise.resolve());
    const repo = asFixture<ExecutionLeaseRepository>({ treeGoneOf, acquire, release });

    await expect(acquiredUnlessErased(repo, TREE, seconds(10))).rejects.toBe(markError);
    expect(release).toHaveBeenCalledWith(LEASE);

    release.mockClear();
    acquire.mockResolvedValueOnce(LOST_LEASE);
    await expect(acquiredUnlessErased(repo, TREE, seconds(10))).rejects.toBe(markError);
    expect(release).not.toHaveBeenCalled();

    acquire.mockResolvedValueOnce(undefined);
    expect(await acquiredUnlessErased(repo, TREE, seconds(10))).toBeUndefined();
    expect(release).not.toHaveBeenCalled();

    acquire.mockRejectedValueOnce(acquireError);
    await expect(acquiredUnlessErased(repo, TREE, seconds(10))).rejects.toBe(acquireError);
  });

  it("unlessErased returns undefined when erased, rethrows ask/mark errors and returns the answer", async () => {
    const markError = new Error("mark unreadable");
    const askError = new Error("ask failed");
    const treeGoneOf = vi.fn(() => Promise.resolve<TreeGone | undefined>(TreeGone.Erased));
    const repo = asFixture<Pick<ExecutionLeaseRepository, "treeGoneOf">>({ treeGoneOf });

    expect(await unlessErased(repo, LEASE, () => Promise.resolve("ok"))).toBeUndefined();
    expect(await unlessErased(repo, LEASE, () => Promise.reject<string>(askError))).toBeUndefined();

    treeGoneOf.mockResolvedValue(undefined);
    expect(await unlessErased(repo, LEASE, () => Promise.resolve("ok"))).toBe("ok");
    await expect(unlessErased(repo, LEASE, () => Promise.reject(askError))).rejects.toBe(askError);

    treeGoneOf.mockRejectedValue(markError);
    await expect(unlessErased(repo, LEASE, () => Promise.resolve("ok"))).rejects.toBe(markError);
    expect(
      await unlessErased(repo, LEASE, () => Promise.resolve<string | undefined>(undefined)),
    ).toBeUndefined();
  });
});

describe("#928, #1759: fronts, storeOutsideComponent and guardOf", () => {
  it("fronts points at the underlying target of both raw and bounded stores", () => {
    const raw = { id: 1 };
    const bounded = boundedStoreOf(FencedEffectRepository, raw, { clock: new VirtualClock() });
    const frontA = {};
    const frontB = {};

    fronts(frontA, raw);
    fronts(frontB, bounded);

    expect(targetOf(frontA)).toBe(raw);
    expect(targetOf(frontB)).toBe(raw);
  });

  it("storeOutsideComponent leaves non-framework contracts as they are and caches framework proxies", async () => {
    class CustomService {
      who(): string | undefined {
        return components.getStore()?.name;
      }
    }
    const custom = new CustomService();
    expect(storeOutsideComponent(CustomService, custom)).toBe(custom);
    expect(inComponent("step", "read-only", () => custom.who())).toBe("step");

    class FakeEffect {
      readonly tag = "ok";
      who(): string | undefined {
        return components.getStore()?.name;
      }
      stream(withReturn: boolean): AsyncIterable<string | undefined> {
        let count = 0;
        const iter: AsyncIterator<string | undefined> = {
          next: () =>
            Promise.resolve(
              count++ === 0
                ? { done: false, value: components.getStore()?.name }
                : { done: true, value: undefined },
            ),
          ...(withReturn
            ? {
                return: () => Promise.resolve({ done: true, value: components.getStore()?.name }),
              }
            : {}),
        };
        return { [Symbol.asyncIterator]: () => iter };
      }
    }

    const raw = new FakeEffect();
    const proxy = storeOutsideComponent(FencedEffectRepository, raw);
    expect(storeOutsideComponent(FencedEffectRepository, raw)).toBe(proxy);
    expect(proxy.tag).toBe("ok");
    expect(proxy.constructor).toBe(FakeEffect);
    expect(inComponent("step", "read-only", () => proxy.who())).toBeUndefined();

    const stream = inComponent("step", "read-only", () => proxy.stream(true));
    const withReturn = stream[Symbol.asyncIterator]();
    expect(await inComponent("step", "read-only", () => withReturn.next())).toEqual({
      done: false,
      value: undefined,
    });
    expect(
      await inComponent("step", "read-only", () =>
        withReturn.return === undefined ? Promise.resolve(undefined) : withReturn.return(),
      ),
    ).toEqual({
      done: true,
      value: undefined,
    });

    const withoutReturn = inComponent("step", "read-only", () => proxy.stream(false))[
      Symbol.asyncIterator
    ]();
    expect("return" in withoutReturn).toBe(false);
    expect(await inComponent("step", "read-only", () => withoutReturn.next())).toEqual({
      done: false,
      value: undefined,
    });
  });

  it("guardOf runs for production target and never for a dry-run overlay", async () => {
    class Ledger {
      constructor(readonly name: string) {}
      who(): Promise<string> {
        return Promise.resolve(this.name);
      }
    }
    const guardOf = vi.fn(
      () => (_store: object, _args: readonly unknown[], call: () => unknown) => call(),
    );
    const parts: StoreCallParts = { clock: new VirtualClock(), routesDryRun: true, guardOf };
    const store = boundedStoreOf(Ledger, new Ledger("live"), parts);
    const scope = new DryRunScope(
      parts,
      resolvedDryRun(true),
      { overlayOf: () => new Ledger("overlay") },
      () => new Date(0),
    );

    expect(await inDryRun(scope, () => store.who())).toBe("overlay");
    expect(guardOf).not.toHaveBeenCalled();

    expect(await store.who()).toBe("live");
    expect(guardOf).toHaveBeenCalledWith(Ledger, "who");
  });
});

describe("#1609, #1878: outages.saw, thrownByUserCode and slow work bound", () => {
  class Store {
    run(_key: unknown, _work?: () => unknown): Promise<string> {
      return Promise.resolve("ok");
    }
  }

  it("remembered reports failures to outages with leaseExecutionId when leased and undefined when unleased", async () => {
    const saw = vi.fn();
    const parts: StoreCallParts = { clock: new VirtualClock(), outages: { saw } };
    const syncError = new Error("sync boom");
    const syncStore = boundedStoreOf(
      Store,
      Object.assign(new Store(), {
        run: () => {
          throw syncError;
        },
      }),
      parts,
    );

    expect(() => syncStore.run("k")).toThrow(syncError);
    expect(saw).toHaveBeenCalledWith(
      {
        contract: Store,
        args: ["k"],
        operation: "run",
        leaseExecutionId: undefined,
      },
      syncError,
    );

    saw.mockClear();
    const asyncError = new Error("async boom");
    const asyncStore = boundedStoreOf(
      Store,
      Object.assign(new Store(), { run: () => Promise.reject(asyncError) }),
      parts,
    );
    const { lease } = heldLease(seconds(25));
    await expect(leaseScope(lease, () => asyncStore.run("k2"))).rejects.toBe(asyncError);
    expect(saw).toHaveBeenCalledWith(
      {
        contract: Store,
        args: ["k2"],
        operation: "run",
        leaseExecutionId: "root-1",
      },
      asyncError,
    );
  });

  it("thrownByUserCode marks Errors so they are not reported as outages and do not trigger hand-over for LockTimeout, while OutcomeUnknown still hands over", async () => {
    const saw = vi.fn();
    const parts: StoreCallParts = { clock: new VirtualClock(), outages: { saw } };
    const lockErr = new StoreError.LockTimeout({ message: "locked" });
    expect(thrownByUserCode(lockErr)).toBe(lockErr);
    expect(thrownByUserCode("not-an-error")).toBe("not-an-error");

    const unknownErr = new StoreError.OutcomeUnknown({
      store: "Store",
      operation: "run",
      source: StoreOutcomeSource.Transport,
    });
    expect(thrownByUserCode(unknownErr)).toBe(unknownErr);

    const { lease, abandoned } = heldLease(seconds(25));
    const lockStore = boundedStoreOf(
      Store,
      Object.assign(new Store(), { run: () => Promise.reject(lockErr) }),
      parts,
    );
    expect(await leaseScope(lease, () => outcomeOf(lockStore.run("k")))).toBe(lockErr);
    expect(saw).not.toHaveBeenCalled();
    expect(abandoned).toEqual([]);

    const unknownStore = boundedStoreOf(
      Store,
      Object.assign(new Store(), { run: () => Promise.reject(unknownErr) }),
      parts,
    );
    const handed = await leaseScope(lease, () => outcomeOf(unknownStore.run("k")));
    expect(handed).toMatchObject({ name: "ExecutionLeaseLostError" });
    expect(saw).not.toHaveBeenCalled();
    expect(abandoned).toEqual([unknownErr]);
  });

  it("timedOut uses Math.max(timeout, STORE_CALL_BOUND) when judging slow work", async () => {
    const clock = new VirtualClock();
    const store = boundedStoreOf(
      FencedEffectRepository,
      asFixture<FencedEffectRepository>({
        runOnce: (_key: unknown, work: () => unknown) => {
          work();
          return silent();
        },
      }),
      { clock },
    );
    const { lease } = heldLease(seconds(5));
    // With 5s remaining (< STORE_CALL_BOUND of 15s), work taking 4s is < 0.5 * 15s
    // (NOT slow work), whereas Math.min would use 5s and wrongly flag 4s >= 2.5s as slow work.
    const call = outcomeOf(
      leaseScope(lease, () =>
        store.runOnce(asFixture<EffectKey>({ idempotencyKey: "k" }), () => silent<never>()),
      ),
    );
    await clock.advance(seconds(4));
    await clock.advance(seconds(1));
    const error = await call;

    expect(error).toBeInstanceOf(Error);
    expect((error as Error).cause).toBeInstanceOf(StoreError.CallTimeout);
    expect(isOfSlowWork((error as Error).cause)).toBe(false);
    expect(STORE_CALL_BOUND).toBeGreaterThan(seconds(5));
  });
});
