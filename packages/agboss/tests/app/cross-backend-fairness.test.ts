/**
 * #1616: focused unit tests for `cross-backend-fairness`, `queue-fairness-wiring`, `lease-place`,
 * and `waiting-mark` edge cases (startup refusals, skip scoping, pass-over, undo/abort guards).
 */
import { childrenWait } from "../../src/app/remote/children-wait.js";
import { describe, expect, it, vi } from "vitest";
import {
  assertCrossBackendFairness,
  externalActiveCountsOf,
  holdingScopeOf,
  splitClaimFor,
  splitFairnessPartsOf,
} from "../../src/app/remote/cross-backend-fairness.js";
import {
  QueueFairnessWiring,
  fairnessWiringOf,
} from "../../src/app/remote/queue-fairness-wiring.js";
import { WaitingMark } from "../../src/app/waiting-mark.js";
import { StoreError, StoreErrorKind } from "../../src/core/error-families/store-errors.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import type { ExecutionLease } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { InMemoryRootExecutionQueueRepository } from "../../src/infrastructure/in-memory-root-execution-queue.repository.js";
import {
  areBackendsDifferent,
  backendOfStore,
  isQueueLeasesElsewhere,
} from "../../src/infrastructure/lease-place.js";
import { QueueBalancingStrategy } from "../../src/models/policies/rate-limit-policy.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";

const { Fifo, TenantRoundRobin, TenantLeastInFlight } = QueueBalancingStrategy;

class BackendA {
  static readonly store = { backend: "backend-a" };
  readonly kind = "a";
}
class BackendB {
  static readonly store = { backend: "backend-b" };
  readonly kind = "b";
}
class EmptyBackend {
  static readonly store = { backend: "" };
  readonly kind = "empty";
}
class NoBackend {
  readonly kind = "none";
}

const of = (cls: { readonly prototype: object }): object => Object.create(cls.prototype) as object;

const leasesOf = (cls: { readonly prototype: object }): InMemoryExecutionLeaseRepository =>
  Object.create(cls.prototype) as InMemoryExecutionLeaseRepository;

const rootQueueOf = (cls: { readonly prototype: object }): InMemoryRootExecutionQueueRepository =>
  Object.create(cls.prototype) as InMemoryRootExecutionQueueRepository;

const childQueueOf = (cls: { readonly prototype: object }): InMemoryChildExecutionQueueRepository =>
  Object.create(cls.prototype) as InMemoryChildExecutionQueueRepository;

const withCounts = (cls: { readonly prototype: object }, counts: ReadonlyMap<string, number>) => {
  const spy = vi.fn(() => Promise.resolve(counts));
  const store = Object.assign(
    Object.create(cls.prototype) as InMemoryRootExecutionQueueRepository,
    { activeCountsByTenant: spy },
  );
  return { store, spy };
};

const leaseOf = (): ExecutionLease => ({
  tenantId: "t1",
  rootExecutionId: "r1",
  holderInstanceId: "i1",
  token: 1,
  expiresAt: new Date("2026-01-01T00:01:00Z"),
  remaining: seconds(60),
  takenOverFrom: undefined,
});

describe("#1616: lease-place backend checks", () => {
  it("reads declared backend, treating undeclared, null-proto, and empty string as undefined", () => {
    expect(backendOfStore(of(BackendA))).toBe("backend-a");
    expect(backendOfStore(of(EmptyBackend))).toBeUndefined();
    expect(backendOfStore(of(NoBackend))).toBeUndefined();
    expect(backendOfStore(Object.create(null) as object)).toBeUndefined();
  });

  it("areBackendsDifferent fails closed when either store lacks a backend or differs", () => {
    expect(areBackendsDifferent(of(BackendA), of(BackendA))).toBe(false);
    expect(areBackendsDifferent(of(BackendA), of(BackendB))).toBe(true);
    expect(areBackendsDifferent(of(NoBackend), of(BackendA))).toBe(true);
    expect(areBackendsDifferent(of(BackendA), of(NoBackend))).toBe(true);
    expect(areBackendsDifferent(of(NoBackend), of(NoBackend))).toBe(true);
    expect(isQueueLeasesElsewhere(of(NoBackend), of(NoBackend) as never)).toBe(true);
    expect(isQueueLeasesElsewhere(of(BackendA), of(BackendA) as never)).toBe(false);
    expect(isQueueLeasesElsewhere(of(BackendA), of(BackendB) as never)).toBe(true);
  });
});

describe("#1616: cross-backend-fairness helpers", () => {
  it("splitFairnessPartsOf returns empty on same backend and populates all fields when split", () => {
    const leases = leasesOf(BackendA);
    const rootSame = rootQueueOf(BackendA);
    const childSame = childQueueOf(BackendA);
    expect(
      splitFairnessPartsOf({
        executionLeases: leases,
        rootQueue: rootSame,
        childQueue: childSame,
      }),
    ).toStrictEqual({});

    const childOther = childQueueOf(BackendB);
    expect(
      splitFairnessPartsOf({
        executionLeases: leases,
        rootQueue: rootSame,
        childQueue: childOther,
      }),
    ).toStrictEqual({
      rootQueue: rootSame,
      childQueue: childOther,
      rootLeasesElsewhere: false,
      childLeasesElsewhere: true,
    });
  });

  it("assertCrossBackendFairness allows same backend or Fifo without cap, refuses missing activeCountsByTenant", () => {
    const same = {
      rootQueue: rootQueueOf(BackendA),
      childQueue: childQueueOf(BackendA),
    };
    expect(() => {
      assertCrossBackendFairness({ balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 }, same);
    }).not.toThrow();

    const missingBoth = {
      rootQueue: rootQueueOf(BackendA),
      childQueue: childQueueOf(BackendB),
    };
    expect(() => {
      assertCrossBackendFairness({ balancing: Fifo }, missingBoth);
    }).not.toThrow();

    try {
      assertCrossBackendFairness(
        { balancing: TenantRoundRobin, maxConcurrentPerTenant: 2 },
        missingBoth,
      );
      expect.unreachable("should refuse missing root activeCountsByTenant");
    } catch (error) {
      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).kind).toBe(StoreErrorKind.DeploymentUnsupported);
      expect((error as Error).message).toContain("maxConcurrentPerTenant");
      expect((error as Error).message).toContain(
        "RootExecutionQueueRepository.activeCountsByTenant",
      );
    }

    const onlyRoot = {
      rootQueue: withCounts(BackendA, new Map()).store,
      childQueue: childQueueOf(BackendB),
    };
    try {
      assertCrossBackendFairness({ balancing: TenantLeastInFlight }, onlyRoot);
      expect.unreachable("should refuse missing child activeCountsByTenant");
    } catch (error) {
      expect(error).toBeInstanceOf(StoreError);
      expect((error as StoreError).kind).toBe(StoreErrorKind.DeploymentUnsupported);
      expect((error as Error).message).toContain("tenant-least-in-flight");
      expect((error as Error).message).toContain(
        "ChildExecutionQueueRepository.activeCountsByTenant",
      );
    }
  });

  it("holdingScopeOf distinguishes cluster vs instance vs undefined and tolerates missing hasQueuedUnderCap", async () => {
    const capQueue = {
      hasQueuedUnderCap: vi.fn((f: { excludeTenantIds?: readonly string[] }) =>
        Promise.resolve(f.excludeTenantIds === undefined),
      ),
    };
    expect(await holdingScopeOf({}, { strategy: TenantRoundRobin })).toBeUndefined();
    expect(
      await holdingScopeOf(capQueue, {
        strategy: TenantRoundRobin,
        maxConcurrentPerTenant: 1,
        excludeTenantIds: ["t1"],
      }),
    ).toBe("instance");
    expect(
      await holdingScopeOf(
        { hasQueuedUnderCap: () => Promise.resolve(false) },
        { strategy: TenantRoundRobin, maxConcurrentPerTenant: 1, excludeTenantIds: ["t1"] },
      ),
    ).toBe("cluster");
    expect(
      await holdingScopeOf(
        { hasQueuedUnderCap: () => Promise.resolve(false) },
        { strategy: TenantRoundRobin, excludeTenantIds: ["t1"] },
      ),
    ).toBe("instance");
    expect(
      await holdingScopeOf(
        { hasQueuedUnderCap: () => Promise.resolve(false) },
        { strategy: TenantRoundRobin },
      ),
    ).toBeUndefined();
    expect(
      await holdingScopeOf({}, { strategy: TenantRoundRobin, maxConcurrentPerTenant: 1 }),
    ).toBeUndefined();
    expect(
      await holdingScopeOf({}, { strategy: TenantRoundRobin, excludeTenantIds: ["t1"] }),
    ).toBeUndefined();
  });

  it("externalActiveCountsOf queries opposite queue, passes elsewhere flag, and hides empty maps", async () => {
    const rootCounts = new Map([["t1", 2]]);
    const childCounts = new Map([["t2", 1]]);
    const root = withCounts(BackendA, rootCounts);
    const child = withCounts(BackendB, new Map());
    const nonEmptyChild = withCounts(BackendB, childCounts);
    expect(await externalActiveCountsOf("root", undefined, nonEmptyChild.store)).toBeUndefined();
    expect(await externalActiveCountsOf("child", root.store, undefined)).toBeUndefined();
    expect(await externalActiveCountsOf("root", root.store, child.store, true)).toBeUndefined();
    expect(child.spy).toHaveBeenCalledWith({ areLeasesElsewhere: true });
    expect(await externalActiveCountsOf("child", root.store, child.store, false)).toBe(rootCounts);
    expect(root.spy).toHaveBeenCalledWith(undefined);
    expect(
      await externalActiveCountsOf("root", root.store, rootQueueOf(BackendB) as never),
    ).toBeUndefined();
  });

  it("splitClaimFor keeps only defined optional fields and reads opposite backend counts", async () => {
    const root = withCounts(BackendA, new Map([["r", 1]]));
    const child = withCounts(BackendB, new Map([["c", 3]]));
    const emptyChild = withCounts(BackendB, new Map());
    const parts = {
      rootQueue: root.store,
      childQueue: child.store,
      rootLeasesElsewhere: true,
      childLeasesElsewhere: false,
    };

    const forRoot = await splitClaimFor(
      "root",
      { strategy: TenantRoundRobin, maxConcurrentPerTenant: 2, excludeTenantIds: ["x"] },
      parts,
    );
    expect(forRoot).toStrictEqual({
      strategy: TenantRoundRobin,
      maxConcurrentPerTenant: 2,
      excludeTenantIds: ["x"],
      areLeasesElsewhere: true,
      externalActiveByTenant: new Map([["c", 3]]),
    });
    expect(child.spy).toHaveBeenCalledWith(undefined);

    const noExt = await splitClaimFor(
      "root",
      { strategy: TenantRoundRobin },
      { ...parts, childQueue: emptyChild.store },
    );
    expect(noExt).toStrictEqual({
      strategy: TenantRoundRobin,
      areLeasesElsewhere: true,
    });
    expect("externalActiveByTenant" in noExt).toBe(false);

    const forChild = await splitClaimFor("child", { strategy: TenantLeastInFlight }, parts);
    expect(forChild).toStrictEqual({
      strategy: TenantLeastInFlight,
      externalActiveByTenant: new Map([["r", 1]]),
    });
    expect(root.spy).toHaveBeenCalledWith({ areLeasesElsewhere: true });
  });
});

describe("#1616: QueueFairnessWiring and childrenWait edge cases", () => {
  it("tracks only live rows, passes over only non-Fifo live rows once, and merges exclusions", async () => {
    const wiring = new QueueFairnessWiring({
      balancing: TenantRoundRobin,
      maxConcurrentPerTenantOnInstance: 1,
    });
    wiring.entered({ tenantId: "shadow", executionId: "s1", isShadowDryRun: true });
    expect(wiring.claim()).toStrictEqual({ strategy: TenantRoundRobin });

    wiring.entered({ tenantId: "t1", executionId: "e1" });
    wiring.putBack("root", { tenantId: "t2", executionId: "e2" });
    const seen: unknown[] = [];
    const picked = await wiring.claimed<string>("root", (f) => {
      seen.push(f);
      return Promise.resolve(undefined);
    });
    expect(picked).toBeUndefined();
    expect(seen).toStrictEqual([
      { strategy: TenantRoundRobin, excludeTenantIds: ["t1", "t2"] },
      { strategy: TenantRoundRobin, excludeTenantIds: ["t1"] },
    ]);

    const second: unknown[] = [];
    await wiring.claimed("root", (f) => {
      second.push(f);
      return Promise.resolve(undefined);
    });
    expect(second).toStrictEqual([{ strategy: TenantRoundRobin, excludeTenantIds: ["t1"] }]);

    const fifo = new QueueFairnessWiring({ balancing: Fifo, maxConcurrentPerTenant: 1 });
    fifo.putBack("root", { tenantId: "t1", executionId: "e1" });
    const fifoSeen: unknown[] = [];
    await fifo.claimed("root", (f) => {
      fifoSeen.push(f);
      return Promise.resolve(undefined);
    });
    expect(fifoSeen).toStrictEqual([{ strategy: Fifo, maxConcurrentPerTenant: 1 }]);

    const fifoNoCap = new QueueFairnessWiring({ balancing: Fifo });
    fifoNoCap.putBack("root", { tenantId: "t1", executionId: "e1" });
    const fifoNoCapSeen: unknown[] = [];
    await fifoNoCap.claimed("root", (f) => {
      fifoNoCapSeen.push(f);
      return Promise.resolve(undefined);
    });
    expect(fifoNoCapSeen).toStrictEqual([undefined]);

    wiring.putBack("root", { tenantId: "s", executionId: "s1", isShadowDryRun: true });
    const shadowSeen: unknown[] = [];
    await wiring.claimed("root", (f) => {
      shadowSeen.push(f);
      return Promise.resolve(undefined);
    });
    expect(shadowSeen).toHaveLength(1);
  });

  it("handles placeFreed/whenPlaceFreed, lookAgainWhileWaiting errors, skippedWhileWaiting, and claim shapes", async () => {
    const noCap = new QueueFairnessWiring({ balancing: Fifo });
    let woken = 0;
    const stopNoCap = noCap.whenPlaceFreed(() => {
      woken += 1;
    });
    const globalFreed = vi.fn();
    const unsubGlobal = remoteChildSignals.onPlaceFreed(globalFreed);
    noCap.placeFreed();
    remoteChildSignals.placeFreed();
    expect(woken).toBe(0);
    expect(globalFreed).toHaveBeenCalledTimes(1);
    unsubGlobal();
    stopNoCap();
    expect(noCap.claim()).toBeUndefined();
    const noCapCount = vi.fn(() => Promise.resolve({ queued: 5 }));
    expect(await noCap.skippedWhileWaiting("root", { countByStatus: noCapCount })).toBe(false);
    expect(noCapCount).not.toHaveBeenCalled();

    const clock = new VirtualClock();
    const capped = new QueueFairnessWiring(
      { balancing: Fifo, maxConcurrentPerTenant: 2 },
      { clock },
    );
    expect(
      await capped.skippedWhileWaiting("root", {
        countByStatus: () => Promise.resolve({ queued: 2 }),
        hasQueuedUnderCap: () => Promise.resolve(false),
      }),
    ).toBe(true);
    expect(
      await capped.skippedWhileWaiting("root", {
        countByStatus: () => Promise.resolve({ queued: 2 }),
        hasQueuedUnderCap: () => Promise.resolve(true),
      }),
    ).toBe(false);
    const stopCap = capped.whenPlaceFreed(() => {
      woken += 1;
    });
    capped.placeFreed();
    expect(woken).toBe(1);
    stopCap();
    capped.placeFreed();
    expect(woken).toBe(1);

    await expect(
      capped.lookAgainWhileWaiting({
        countByStatus: () => Promise.reject(new Error("read failed")),
      }),
    ).resolves.toBeUndefined();
    expect(capped.claim()).toStrictEqual({ strategy: Fifo, maxConcurrentPerTenant: 2 });

    // fairnessWiringOf refuses cross-backend without activeCountsByTenant
    expect(() =>
      fairnessWiringOf(
        { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 },
        {
          executionLeases: leasesOf(BackendA),
          rootQueue: rootQueueOf(BackendA),
          childQueue: childQueueOf(BackendB),
          clock,
        },
      ),
    ).toThrow(/activeCountsByTenant/);

    // isSplitCounted false when root/child missing
    const splitMissingRoot = new QueueFairnessWiring({
      balancing: TenantRoundRobin,
      maxConcurrentPerTenant: 1,
    });
    expect(splitMissingRoot.isSplitCounted).toBe(false);
    expect(await splitMissingRoot.claimFor("root")).toStrictEqual({
      strategy: TenantRoundRobin,
      maxConcurrentPerTenant: 1,
    });

    const withClocklessCap = new QueueFairnessWiring({
      balancing: TenantRoundRobin,
      maxConcurrentPerTenant: 2,
    });
    expect(withClocklessCap.isSplitCounted).toBe(false);
    expect(withClocklessCap.claim()).toStrictEqual({
      strategy: TenantRoundRobin,
      maxConcurrentPerTenant: 2,
    });
    // lookAgainWhileWaiting is a no-op without clock
    const countSpy = vi.fn(() => Promise.resolve({ queued: 1 }));
    await withClocklessCap.lookAgainWhileWaiting({ countByStatus: countSpy });
    expect(countSpy).not.toHaveBeenCalled();

    // split wiring with missing childQueue or isWaitMarked=false
    const unMarkedSplit = new QueueFairnessWiring(
      { balancing: TenantRoundRobin },
      { rootQueue: rootQueueOf(BackendA), childQueue: childQueueOf(BackendB) },
    );
    expect(unMarkedSplit.isSplitCounted).toBe(false);
    const partialSplit = new QueueFairnessWiring(
      { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 },
      { rootQueue: rootQueueOf(BackendA) },
    );
    expect(partialSplit.isSplitCounted).toBe(false);
    const partialChildOnly = new QueueFairnessWiring(
      { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 },
      { childQueue: childQueueOf(BackendB) },
    );
    expect(partialChildOnly.isSplitCounted).toBe(false);

    // non-split with base !== undefined does NOT call splitClaimFor
    const partialWithFlag = new QueueFairnessWiring(
      { balancing: TenantRoundRobin, maxConcurrentPerTenant: 1 },
      { rootQueue: rootQueueOf(BackendA), rootLeasesElsewhere: true },
    );
    expect(await partialWithFlag.claimFor("root")).toStrictEqual({
      strategy: TenantRoundRobin,
      maxConcurrentPerTenant: 1,
    });

    // split-counted with Fifo and no caps returns undefined without calling splitClaimFor
    const splitFifoNoCap = new QueueFairnessWiring(
      { balancing: QueueBalancingStrategy.Fifo },
      { rootQueue: rootQueueOf(BackendA), childQueue: childQueueOf(BackendB) },
    );
    expect(await splitFifoNoCap.claimFor("root")).toBeUndefined();

    // skippedWhileWaiting returns false without reading queue when hasCaps is false even if claim() !== undefined
    const rrNoCap = new QueueFairnessWiring({ balancing: TenantRoundRobin });
    const rrCountSpy = vi.fn(() => Promise.resolve({ queued: 5 }));
    expect(await rrNoCap.skippedWhileWaiting("root", { countByStatus: rrCountSpy })).toBe(false);
    expect(rrCountSpy).not.toHaveBeenCalled();

    // skippedWhileWaiting returns false without reading queue when claim() === undefined even if hasCaps is true
    const fifoInstanceCap = new QueueFairnessWiring({
      balancing: Fifo,
      maxConcurrentPerTenantOnInstance: 1,
    });
    const instCountSpy = vi.fn(() => Promise.resolve({ queued: 5 }));
    expect(await fifoInstanceCap.skippedWhileWaiting("root", { countByStatus: instCountSpy })).toBe(
      false,
    );
    expect(instCountSpy).not.toHaveBeenCalled();

    // skippedWhileWaiting returns false without calling hasQueuedUnderCap when askedFor returns undefined
    const askedUndefined = new QueueFairnessWiring(
      { balancing: Fifo, maxConcurrentPerTenant: 1 },
      { clock },
    );
    vi.spyOn(askedUndefined, "askedFor").mockResolvedValueOnce(undefined);
    const underCapSpy = vi.fn(() => Promise.resolve(false));
    expect(
      await askedUndefined.skippedWhileWaiting("root", {
        countByStatus: () => Promise.resolve({ queued: 1 }),
        hasQueuedUnderCap: underCapSpy,
      }),
    ).toBe(false);
    expect(underCapSpy).not.toHaveBeenCalled();
  });

  it("childrenWait asks with the build's filter and the tenants' share, capped or not, and for isolated children only where they run", async () => {
    const childQueue = {
      countByStatus: vi.fn(() =>
        Promise.resolve({ queued: 2, running: 0, oldestQueuedAt: undefined }),
      ),
      hasClaimable: vi.fn(() => Promise.resolve(true)),
      findQueuedIsolatedWorkerChildren: vi.fn(() => Promise.resolve([{} as never])),
    };
    const build = { buildSequence: 1, entries: [] };
    const childEligibility = () => Promise.resolve(build);
    const fairness = new QueueFairnessWiring({
      balancing: TenantRoundRobin,
      maxConcurrentPerTenant: 1,
    });
    const share = { strategy: TenantRoundRobin, maxConcurrentPerTenant: 1 };
    const askedFor = vi.spyOn(fairness, "askedFor");

    expect(await childrenWait({ childQueue, childEligibility, fairness })).toBe(true);
    expect(askedFor).toHaveBeenLastCalledWith("child");
    expect(childQueue.hasClaimable).toHaveBeenLastCalledWith(build, share);
    expect(await childrenWait({ childQueue })).toBe(true);
    expect(childQueue.hasClaimable).toHaveBeenLastCalledWith(undefined, undefined);

    childQueue.hasClaimable.mockResolvedValue(false);
    expect(await childrenWait({ childQueue, childEligibility, fairness })).toBe(false);
    expect(childQueue.findQueuedIsolatedWorkerChildren).not.toHaveBeenCalled();
    const isolating = { childQueue, childEligibility, fairness, runsIsolated: true };
    expect(await childrenWait(isolating)).toBe(true);
    expect(childQueue.findQueuedIsolatedWorkerChildren).toHaveBeenCalledWith(1, build, share);
    childQueue.findQueuedIsolatedWorkerChildren.mockResolvedValue([]);
    expect(await childrenWait(isolating)).toBe(false);

    childQueue.countByStatus.mockClear();
    childQueue.hasClaimable.mockResolvedValue(true);
    expect(await childrenWait({ childQueue, runsChildren: false })).toBe(false);
    expect(childQueue.countByStatus).not.toHaveBeenCalled();
  });
});

describe("#1616: WaitingMark abort, closed set, and missing markWaitingForChildren", () => {
  it("closes on lost abort, ignores set() after close, and handles missing markWaitingForChildren", async () => {
    const clock = new VirtualClock();
    const lost = new AbortController();
    const mark = vi.fn(() => Promise.resolve(true));
    const wm = new WaitingMark(
      {
        waitingRows: { queue: { markWaitingForChildren: mark }, areLeasesElsewhere: false },
        clock,
      },
      leaseOf(),
      lost.signal,
    );
    lost.abort();
    await Promise.resolve();
    wm.set(true, 2);
    expect(remoteChildSignals.isParentWaiting("t1\0r1")).toBe(false);
    expect(mark).not.toHaveBeenCalled();

    const sleepSpy = vi.fn(() => Promise.resolve());
    const spyClock = Object.create(clock) as VirtualClock;
    spyClock.sleep = sleepSpy;
    const noMethod = new WaitingMark(
      { waitingRows: { queue: {}, areLeasesElsewhere: false }, clock: spyClock },
      leaseOf(),
      new AbortController().signal,
    );
    noMethod.set(true, 2);
    await noMethod.close(true);
    expect(sleepSpy).not.toHaveBeenCalled();
    expect(remoteChildSignals.isParentWaiting("t1\0r1")).toBe(false);

    const noRows = new WaitingMark(
      { waitingRows: undefined, clock: spyClock },
      { ...leaseOf(), takenOverFrom: { holderInstanceId: "dead-worker", token: 0 } },
      new AbortController().signal,
    );
    await noRows.close(true);
    expect(sleepSpy).not.toHaveBeenCalled();
  });
});
