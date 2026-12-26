import { NO_LOSS } from "../../src/testing/contracts/lease-taker.js";
import { TEST_TAKE } from "../helpers/lease-take.js";
import { StoreError } from "../../src/core/error-families/store-errors.js";
import { fencedRefusalOf } from "../../src/app/lease-lost.js";
/**
 * #928 AC1 (abandon) — a held lease handed over because a store call under it did not answer: its
 * signal aborts with the hand-over, its renewals stop, its token is no more a fenced holder's, its
 * audit rows are written (each within the 15 s of an unleased call); nothing is released, retired
 * or announced — the lease expires in its store and the next holder reconciles.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  executionLeasesOf,
  type AuditLogWriter,
  type LeaseTake,
} from "../../src/app/execution-leases.js";
import {
  GivenUpWhy,
  keptGivenUpIn,
  whyGivenUp,
  type GivenUpLease,
  type KeepGivenUp,
} from "../../src/app/lease-abandon.js";
import { callScopeOf, leaseScope } from "../../src/app/lease-scope.js";
import { handedOverOf, isHandedOver } from "../../src/app/handed-over.js";
import { HeldLease } from "../../src/app/held-lease.js";
import { leaseReleases } from "../../src/app/lease-releases.js";
import { boundedStoreOf } from "../../src/app/store-call-bound.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { applicationContextOf } from "../../src/flow/context/application-context.js";
import { nodeEventOf } from "../../src/flow/observers/execution-event.js";
import { ExecutionLeaseLostError, StoreOutcomeSource } from "../../src/index.js";
import {
  ExecutionAuditEventKind,
  ExecutionAuditLogRepository,
  HandOverSite,
  LeaseTakeoverReason,
} from "../../src/infrastructure/execution-audit-log.repository.js";
import { InMemoryExecutionAuditLogRepository } from "../../src/infrastructure/in-memory-execution-audit-log.repository.js";
import { InMemoryExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import {
  InMemoryExecutionTreeRepository,
  type ExecutionTreeRepository,
} from "../../src/infrastructure/execution-tree.repository.js";
import { tellOfWork, timedWork } from "../../src/infrastructure/fenced-work-time.js";
import type { StoreWithoutVerdict } from "../../src/infrastructure/store-call-timeout.js";
import { InMemoryDatabase, treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { testFrame } from "../helpers/frame.js";
import { passLive } from "../helpers/live-time.js";
import { until } from "../helpers/until.js";
import { recordingLog } from "../helpers/log.js";
import { storeClockOf } from "../helpers/store-clock.js";

const wasGivenUp = async (
  trees: Pick<ExecutionTreeRepository, "findByIdInTree">,
  lease: GivenUpLease,
): Promise<boolean> => (await whyGivenUp(trees, lease)) === GivenUpWhy.Unreached;

const TREE = { tenantId: "acme", rootExecutionId: "root-abandon" };

/** The lease store that counts what reaches it. */
class CountingLeases extends InMemoryExecutionLeaseRepository {
  readonly calls = { renew: 0, release: 0, retire: 0 };

  override renew(...args: Parameters<InMemoryExecutionLeaseRepository["renew"]>) {
    this.calls.renew += 1;
    return super.renew(...args);
  }

  override release(...args: Parameters<InMemoryExecutionLeaseRepository["release"]>) {
    this.calls.release += 1;
    return super.release(...args);
  }

  override retire(...args: Parameters<InMemoryExecutionLeaseRepository["retire"]>) {
    this.calls.retire += 1;
    return super.retire(...args);
  }
}

/** The audit log whose writes can stop answering. */
class QuietAuditLog extends InMemoryExecutionAuditLogRepository {
  isQuiet = false;
  asked = 0;

  override save(...args: Parameters<InMemoryExecutionAuditLogRepository["save"]>) {
    this.asked += 1;
    return this.isQuiet ? new Promise<never>(() => undefined) : super.save(...args);
  }
}

const unknown = (operation: string): StoreError.CallTimeout =>
  new StoreError.CallTimeout({
    ...{ store: "RateLimitRepository", operation, timeout: seconds(20) },
    source: StoreOutcomeSource.Framework,
  });

async function held(keepGivenUp?: KeepGivenUp, take: LeaseTake = TEST_TAKE) {
  const clock = new VirtualClock();
  const database = new InMemoryDatabase();
  const application = applicationContextOf({
    ...{ name: "abandon-application", version: "1.0.0", instanceId: "instance-1" },
    ...{ startedAt: clock.now(), profiles: ["test"] },
  });
  const store = new CountingLeases(storeClockOf(clock), application, database);
  const audit = new QuietAuditLog(database);
  const { log, entries } = recordingLog();
  const events: AuditLogWriter = {
    repository: boundedStoreOf(ExecutionAuditLogRepository, audit, { clock }),
    observer: new ExecutionObserverManager([]),
    mask: (event) => Promise.resolve(event),
    ...{ log, clock, recording: import("../../src/app/audit-log.js") },
  };
  const taker = { ...NO_LOSS, events, keepGivenUp };
  const lease = await executionLeasesOf(store, clock, taker).hold(TREE, undefined, take);
  const abandon = (cause: StoreWithoutVerdict = unknown("acquire")) =>
    lease.abandon?.(cause) ?? Promise.resolve();
  return { clock, database, store, audit, entries, lease, abandon };
}

const settled = async (): Promise<void> => {
  for (let tick = 0; tick < 20; tick += 1) await new Promise((resolve) => setImmediate(resolve));
};

afterEach(() => {
  vi.restoreAllMocks();
});

describe("#928 AC1: abandon", () => {
  it("AC1: abandon stops renewals, forgets the holder, skips release/retire and leaseReleases.notify; a later release() logs execution.lease-abandoned and returns", async () => {
    const fenced = vi.spyOn(HeldLease.prototype, "fenced");
    const { clock, store, entries, lease, abandon } = await held();
    await passLive(clock, seconds(10));
    expect(store.calls.renew).toBe(1);
    const watch = leaseReleases.watch(treeKeyOf(TREE.tenantId, TREE.rootExecutionId));
    const giveUp = new AbortController();
    const woken = watch.wait(
      (signal) =>
        new Promise<void>((resolve) => {
          signal.addEventListener("abort", () => {
            resolve();
          });
        }),
      giveUp.signal,
    );
    let isWoken = false;
    void woken.then(() => {
      isWoken = true;
    });

    await abandon();
    await passLive(clock, seconds(60));
    // a fenced write of the abandoned token: its holder is forgotten, nothing is stopped again
    handedOverOf(fencedRefusalOf({ scopeKey: "acme:root-abandon", token: 1 }), undefined);
    await lease.release();
    await lease.release({ isRetired: true });
    await settled();
    const isWokenByRelease = isWoken;
    giveUp.abort();
    await woken;
    watch.close();

    expect(store.calls).toEqual({ renew: 1, release: 0, retire: 0 });
    expect(fenced).not.toHaveBeenCalled();
    expect(isWokenByRelease).toBe(false);
    const told = entries.filter((entry) => entry.code === "execution.lease-abandoned");
    expect(told).toHaveLength(2);
    expect(told[0]).toMatchObject({ level: "warn" });
    expect(told[0]?.message).toContain("RateLimitRepository.acquire");
    expect(told[0]?.message).toContain(`execution ${TREE.rootExecutionId} (token 1)`);
  });

  it("AC1: the abort reason is ExecutionLeaseLostError with the cause, a hand-over", async () => {
    const { lease, abandon } = await held();
    const cause = unknown("acquire");

    await abandon(cause);

    const { reason } = lease.signal;
    expect(reason).toBeInstanceOf(ExecutionLeaseLostError);
    expect(reason).toMatchObject({ cause, rootExecutionId: TREE.rootExecutionId });
    expect(isHandedOver(reason)).toBe(true);
    expect(lease.token).toBe(1);
  });

  it("#1850: a lease left to run out by a stop: its word is written before the release ends, nothing given back", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const { lease, store } = await held(keptGivenUpIn(trees));
    const cause = new Error("the app is stopping");

    lease.leaveToExpire(cause);
    await lease.release();

    const own = { tree: TREE, executionId: TREE.rootExecutionId, token: 1 };
    expect(await whyGivenUp(trees, own)).toBe(GivenUpWhy.Stopped);
    expect(store.calls.release).toBe(0);
    expect(isHandedOver(lease.signal.reason)).toBe(true);
    expect(lease.signal.reason).toMatchObject({ rootExecutionId: TREE.rootExecutionId, cause });
  });

  it("abandon after release() resolves cleanly when the current token is already cleared", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const { lease, abandon } = await held(keptGivenUpIn(trees));
    await lease.release();

    await expect(abandon()).resolves.toBeUndefined();
    expect(
      await whyGivenUp(trees, { tree: TREE, executionId: TREE.rootExecutionId, token: 1 }),
    ).toBeUndefined();
  });

  it("release() waits for pending audit reports to settle before resolving", async () => {
    const { audit, clock, lease } = await held();
    audit.isQuiet = true;
    const error = new ExecutionLeaseLostError({ rootExecutionId: TREE.rootExecutionId });
    lease.recordHandOver?.({
      event: nodeEventOf(testFrame()),
      error,
      site: HandOverSite.Step,
    });
    let released = false;
    const releasing = lease.release().then(() => {
      released = true;
    });

    await until(() => audit.asked === 1, "the report write started");
    await clock.advance(seconds(14));
    await settled();
    expect(released).toBe(false);
    await clock.advance(seconds(1));
    await releasing;
    expect(released).toBe(true);
  });

  it("AC1: abandon is idempotent: two concurrent calls, one hand-over, the first cause kept", async () => {
    const { lease, entries, abandon } = await held();
    const [first, second] = [unknown("acquire"), unknown("renew")];

    const calls = [abandon(first), abandon(second)];
    await Promise.all(calls);
    expect(calls[0]).toBe(calls[1]);
    await lease.release();

    expect(lease.signal.reason).toMatchObject({ cause: first });
    expect(entries.find((entry) => entry.code === "execution.lease-abandoned")?.message).toContain(
      "acquire",
    );
  });

  it("AC1: it awaits the reports: the hand-over's row is written first; each write is bounded at 15 s", async () => {
    const quiet = await held();
    quiet.audit.isQuiet = true;
    const error = new ExecutionLeaseLostError({ rootExecutionId: TREE.rootExecutionId });
    quiet.lease.recordHandOver?.({
      event: nodeEventOf(testFrame()),
      error,
      site: HandOverSite.Step,
    });
    let isDone = false;
    void quiet.abandon().then(() => (isDone = true));

    await until(() => quiet.audit.asked === 1, "the row is asked of the store");
    await quiet.clock.advance(seconds(14));
    await settled();
    expect(isDone).toBe(false);
    await quiet.clock.advance(seconds(1));
    await settled();
    expect(isDone).toBe(true);

    const written = await held();
    written.lease.recordHandOver?.({
      ...{ event: nodeEventOf(testFrame()), error, site: HandOverSite.Step },
    });
    await written.abandon();
    const rows = written.database.executionAuditLog.filter(
      (row) => row.kind === ExecutionAuditEventKind.HandedOver,
    );
    expect(rows).toHaveLength(1);
  });
});

/** What a store that was reached and answered no fails with. */
const ANSWERED: readonly StoreWithoutVerdict[] = [
  new StoreError.LockTimeout(),
  new StoreError.Unavailable({
    ...{ store: "PostgresPool", operation: "query" },
    source: StoreOutcomeSource.Store,
  }),
];

describe("#1878: a holder that gives its lease up says that it lives", () => {
  const treesOf = () => new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const given = { tree: TREE, executionId: TREE.rootExecutionId, token: 1 };

  it("for exactly its token, in the tree's keys", async () => {
    const trees = treesOf();
    const { abandon } = await held(keptGivenUpIn(trees));
    expect(await wasGivenUp(trees, given)).toBe(false);
    await abandon();

    expect(await wasGivenUp(trees, given)).toBe(true);
    expect(await wasGivenUp(trees, { ...given, token: 2 })).toBe(false);
    expect(await wasGivenUp(trees, { ...given, executionId: "child-1" })).toBe(false);
  });

  it("and that its own work was too slow, when that ended the call: no excuse, but told", async () => {
    const trees = treesOf();
    const { clock, abandon } = await held(keptGivenUpIn(trees));
    const work = timedWork(clock, () => clock.sleep(seconds(10)));
    const ran = work();
    await clock.advance(seconds(10));
    await ran;
    const cause = unknown("runOnce");
    tellOfWork(cause, work);
    await abandon(cause);

    expect(await whyGivenUp(trees, given)).toBe(GivenUpWhy.SlowWork);
    expect(await wasGivenUp(trees, given)).toBe(false);
  });

  it("a child's own lease says it in the keys of its root's tree, which go with the tree", async () => {
    const trees = treesOf();
    const root = { tenantId: "acme", rootExecutionId: "root-of-all" };
    const { abandon } = await held(keptGivenUpIn(trees), {
      reason: LeaseTakeoverReason.RemoteChild,
      rootExecutionId: root.rootExecutionId,
    });
    await abandon();

    expect(await wasGivenUp(trees, { ...given, tree: root })).toBe(true);
    expect(await wasGivenUp(trees, given)).toBe(false);
    await trees.deleteAllInTree(root);
    expect(await wasGivenUp(trees, { ...given, tree: root })).toBe(false);
  });

  it("a store that answered no (a lock another holds, a deadlock) was reached: nothing is said", async () => {
    const trees = treesOf();
    for (const cause of ANSWERED) {
      const { lease, abandon } = await held(keptGivenUpIn(trees));
      await abandon(cause);
      expect(lease.signal.aborted).toBe(true);
    }

    expect(await wasGivenUp(trees, given)).toBe(false);
  });

  it("a lease that ran out because the lease store gave its renewals no answer says it too", async () => {
    const trees = treesOf();
    const { clock, store, lease } = await held(keptGivenUpIn(trees));
    vi.spyOn(store, "renew").mockRejectedValue(new Error("connect ECONNREFUSED"));
    await passLive(clock, seconds(31), seconds(1));
    await until(() => wasGivenUp(trees, given), "the holder says that it lives");

    expect(lease.signal.aborted).toBe(true);
  });

  it("a process that stood still says nothing: its renewal had failed, then it was blocked to the lease's end", async () => {
    const trees = treesOf();
    const { clock, store, lease } = await held(keptGivenUpIn(trees));
    vi.spyOn(store, "renew").mockRejectedValue(new Error("connect ECONNREFUSED"));
    await passLive(clock, seconds(9), seconds(1));
    await clock.advance(seconds(22));
    await settled();

    expect(lease.signal.aborted).toBe(true);
    expect(await wasGivenUp(trees, given)).toBe(false);
  });

  it("blocked past its tries, it says nothing for the one that failed at the end", async () => {
    const trees = treesOf();
    const { clock, store, lease } = await held(keptGivenUpIn(trees));
    vi.spyOn(store, "renew").mockRejectedValue(new Error("connect ECONNREFUSED"));
    await clock.advance(seconds(24));
    await passLive(clock, seconds(7), seconds(1));
    await settled();

    expect(lease.signal.aborted).toBe(true);
    expect(await wasGivenUp(trees, given)).toBe(false);
  });

  it("a call whose bound passed while the process stood still says nothing, one after a confirmed renewal does", async () => {
    const trees = treesOf();
    const blocked = await held(keptGivenUpIn(trees));
    // the renewal that was due while it stood still has no answer yet when the call's bound is over
    vi.spyOn(blocked.store, "renew").mockReturnValue(new Promise(() => undefined));
    await blocked.clock.advance(seconds(15));
    await blocked.abandon();
    await settled();
    const said = await wasGivenUp(trees, given);

    const recovered = await held(keptGivenUpIn(trees));
    await recovered.clock.advance(seconds(15));
    await recovered.lease.renewNow();
    await recovered.abandon();

    expect(said).toBe(false);
    expect(await wasGivenUp(trees, given)).toBe(true);
  });

  it("a renewal that waits behind a hung call is no standstill", async () => {
    const trees = treesOf();
    const { clock, store, abandon } = await held(keptGivenUpIn(trees));
    vi.spyOn(store, "renew").mockReturnValue(new Promise(() => undefined));
    await passLive(clock, seconds(20), seconds(1));
    await abandon();

    expect(await wasGivenUp(trees, given)).toBe(true);
  });

  it("a lease another took, or one that is released, says nothing", async () => {
    const trees = treesOf();
    const taken = await held(keptGivenUpIn(trees));
    vi.spyOn(taken.store, "renew").mockResolvedValue(undefined);
    await passLive(taken.clock, seconds(10));
    const released = await held(keptGivenUpIn(trees));
    await released.lease.release();
    await settled();

    expect(taken.lease.signal.aborted).toBe(true);
    expect(await wasGivenUp(trees, given)).toBe(false);
  });

  it("it is said outside the lease, and a store that refuses it changes nothing of the hand-over", async () => {
    const leases: unknown[] = [];
    const refusing: Pick<ExecutionTreeRepository, "saveIfAbsentInTree"> = {
      saveIfAbsentInTree: () => {
        leases.push(callScopeOf().lease);
        return Promise.reject(new Error("the store is down"));
      },
    };
    const { lease, abandon } = await held(keptGivenUpIn(refusing));
    await leaseScope(lease, () => abandon());

    expect(leases).toEqual([undefined]);
    expect(lease.signal.reason).toBeInstanceOf(ExecutionLeaseLostError);
  });

  it("keys that cannot be read say nothing", async () => {
    const unread = { findByIdInTree: () => Promise.reject(new Error("the store is down")) };

    expect(await wasGivenUp(unread, given)).toBe(false);
  });
});
