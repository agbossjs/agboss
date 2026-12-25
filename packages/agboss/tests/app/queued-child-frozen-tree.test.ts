/**
 * #1882: a child that waits in the queue while its tree is paused, held or cancelled, and is claimed only then. Its worker reads
 * the tree's marks before the first step and starts nothing; after the unpause the child runs once.
 */
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import { ApplicationContext, ExecutionRole, ExecutionStatus } from "../../src/index.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionAuditLogRepository } from "../../src/infrastructure/execution-audit-log.repository.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import {
  type ExecutionLease,
  ExecutionLeaseRepository,
} from "../../src/infrastructure/execution-lease.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  FarPausedTreeApplication,
  FarPausedTreeSqliteApplication,
  RemoteStart,
  resetTree,
  tree,
} from "./fixtures/paused-tree.workflow.js";

sqliteFilePerTest();
beforeEach(resetTree);
afterEach(() => vi.restoreAllMocks());

const THREAD = "t-1882";
const CHILD_ONCE = ["first", "pay", "last", "received"];

/** `count` seconds of the clock, one by one: the workers look, the holders renew. */
async function pass(clock: VirtualClock, count: number): Promise<void> {
  for (let second = 0; second < count; second += 1) {
    await clock.advance(seconds(1));
    await settle();
  }
}

/** A step that ends only when it is stopped. */
const aborted = (signal: AbortSignal): Promise<void> =>
  new Promise((resolve) => {
    signal.addEventListener("abort", () => {
      resolve();
    });
  });

/** A root whose child is queued and not claimed: no worker finds a row until `claim`. */
async function queued(apps: readonly TestApp[]) {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("the test runs two instances");
  const gate = { isShut: true };
  const claims: string[] = [];
  for (const app of apps) {
    await app.ready();
    const queue = app.resolve(ChildExecutionQueueRepository);
    const real = queue.claimFirstByStatusQueuedOrderByDepthDesc.bind(queue);
    vi.spyOn(queue, "claimFirstByStatusQueuedOrderByDepthDesc").mockImplementation(
      async (...args) => {
        if (gate.isShut) return undefined;
        const row = await real(...args);
        if (row !== undefined) claims.push(row.rootExecutionId);
        return row;
      },
    );
  }
  const saved: { readonly root: string; readonly child: string }[] = [];
  const queue = first.resolve(ChildExecutionQueueRepository);
  const save = queue.saveIfAbsent.bind(queue);
  vi.spyOn(queue, "saveIfAbsent").mockImplementation((row) => {
    saved.push({ root: row.rootExecutionId, child: row.executionId });
    return save(row);
  });
  const call = execute(first, RemoteStart, { note: "go" }, { threadId: THREAD });
  call.catch(() => undefined);
  await until(() => saved.length > 0, "the child is queued");
  await settle();
  const claim = (): void => {
    gate.isShut = false;
    // every worker looks now, before the parent's holder reads its tree's marks
    remoteChildSignals.queued();
  };
  const [row] = saved;
  const root = { tenantId: "default", rootExecutionId: row?.root ?? "" };
  const childStatus = async () =>
    (await queue.findByTenantIdAndExecutionId("default", row?.child ?? ""))?.status;
  const marks = () => second.resolve(ExecutionLeaseRepository).markedOf(root);
  return { first, second, call, claims, claim, root, childStatus, marks };
}

describe.each([
  ["in memory", FarPausedTreeApplication, {}],
  ["on SQLite", FarPausedTreeSqliteApplication, { storage: "listed" }],
] as const)("a child claimed on a tree that must not move, %s", (_store, application, stores) => {
  const test = testWith(application, { ...stores, instances: 2 });

  test.for([InterruptMode.AfterStep, InterruptMode.Immediate])(
    "paused (%s): nothing runs, and after the unpause the child runs once",
    async (mode, { apps, clock }) => {
      const { first, second, call, claims, claim } = await queued(apps);
      await second.pause(THREAD, { mode });
      claim();
      await pass(clock, 65);

      expect(claims.length).toBeGreaterThan(0);
      expect(tree.ran).toEqual([]);
      expect(await call).toMatchObject({
        status: ExecutionStatus.Paused,
        isExternallyPaused: true,
      });

      const claimsPaused = claims.length;
      await pass(clock, 60);
      // at rest nobody waits for the child: it is not claimed again and again
      expect(claims).toHaveLength(claimsPaused);

      const unpaused = first.unpause(THREAD);
      unpaused.catch(() => undefined);
      await pass(clock, 5);
      expect(tree.ran).toEqual(CHILD_ONCE);
      expect(await unpaused).toMatchObject({ status: ExecutionStatus.Finished });
      expect(tree.errors).toEqual([]);
    },
  );

  test("a child that starts nothing is claimed once a look, and its parent's lease changes hands once at most", async ({
    apps,
    clock,
  }) => {
    const { second, call, claims, claim, root } = await queued(apps);
    const takes: number[] = [];
    for (const app of apps) {
      const leases = app.resolve(ExecutionLeaseRepository);
      const taken = (lease: ExecutionLease | undefined): ExecutionLease | undefined => {
        if (lease?.rootExecutionId === root.rootExecutionId) takes.push(lease.token);
        return lease;
      };
      const [acquire, reclaim] = [leases.acquire.bind(leases), leases.reclaim.bind(leases)];
      vi.spyOn(leases, "acquire").mockImplementation(async (...args) =>
        taken(await acquire(...args)),
      );
      vi.spyOn(leases, "reclaim").mockImplementation(async (...args) =>
        taken(await reclaim(...args)),
      );
    }
    await second.pause(THREAD, { mode: InterruptMode.AfterStep });
    claim();
    await pass(clock, 65);

    expect(await call).toMatchObject({ status: ExecutionStatus.Paused });
    expect(tree.ran).toEqual([]);
    expect(claims.length).toBeGreaterThan(0);
    // the parent's holder reads the pause at its next renewal, 7.5 s on: one claim a second until then, none after
    expect(claims.length).toBeLessThanOrEqual(9);
    expect(takes.length).toBeLessThanOrEqual(1);
  });

  test("held by the framework: nothing runs until the hold is gone", async ({ apps, clock }) => {
    const { second, claims, claim, root } = await queued(apps);
    const leases = second.resolve(ExecutionLeaseRepository);
    await leases.raiseFrameworkHold(root, { reason: HoldReason.RestoredValueInvalid });
    claim();
    await pass(clock, 31);

    expect(claims.length).toBeGreaterThan(0);
    expect(tree.ran).toEqual([]);

    await leases.clearFrameworkHold(root);
    await pass(clock, 35);
    expect(tree.ran.filter((step) => step === "pay")).toEqual(["pay"]);
  });

  test("cancelled: nothing runs and nothing is undone", async ({ apps, clock }) => {
    const { second, call, claims, claim, root, childStatus } = await queued(apps);
    // the mark alone: the claim comes before the tree's holder has read it
    await second.resolve(ExecutionLeaseRepository).requestCancel(root);
    claim();
    await pass(clock, 65);

    expect(claims.length).toBeGreaterThan(0);
    expect(tree.ran).toEqual([]);
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    // the tree's end took the row: no worker can claim it any more
    expect(await childStatus()).toBeUndefined();
  });

  test.for([InterruptMode.AfterStep, InterruptMode.Immediate])(
    "app.stop (%s) on another instance: nothing runs and the tree ends stopped",
    async (mode, { apps, clock }) => {
      const { second, call, claim, childStatus, marks } = await queued(apps);
      const stopped = second.stop(THREAD, { mode });
      stopped.catch(() => undefined);
      await until(async () => (await marks()).stop !== undefined, "the stop is durable");
      claim();
      await pass(clock, 35);

      expect(tree.ran).toEqual([]);
      expect(await call).toMatchObject({ status: ExecutionStatus.Stopped });
      await stopped;
      expect(await childStatus()).toBeUndefined();
    },
  );

  test("app.cancel on another instance, the child claimed right after it: nothing runs", async ({
    apps,
    clock,
  }) => {
    const { second, call, claim, marks } = await queued(apps);
    const cancelled = second.cancel(THREAD);
    cancelled.catch(() => undefined);
    await until(async () => (await marks()).isCancelRequested, "the cancel is durable");
    claim();
    await pass(clock, 35);

    expect(tree.ran).toEqual([]);
    expect(await cancelled).toMatchObject({ cancelled: true });
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
  });

  test("a read of the marks that fails runs nothing; the next claim does, once", async ({
    apps,
    clock,
  }) => {
    const { call, claims, claim, root } = await queued(apps);
    // the first read after a claim is the claim's own: the parent's holder reads at its renewals too
    let failed = 0;
    for (const app of apps) {
      const leases = app.resolve(ExecutionLeaseRepository);
      const real = leases.markedOf.bind(leases);
      vi.spyOn(leases, "markedOf").mockImplementation((asked) => {
        if (asked.rootExecutionId !== root.rootExecutionId) return real(asked);
        if (claims.length === 0 || failed > 0) return real(asked);
        failed += 1;
        return Promise.reject(new Error("connection reset"));
      });
    }
    claim();
    await pass(clock, 31);

    expect(tree.ran).toEqual(CHILD_ONCE);
    expect(failed).toBe(1);
    expect(claims).toHaveLength(2);
    expect(await call).toMatchObject({ status: ExecutionStatus.Finished });
  });
});

describe.each([
  ["in memory", FarPausedTreeApplication, {}],
  ["on SQLite", FarPausedTreeSqliteApplication, { storage: "listed" }],
] as const)("a parent on an instance that runs no worker, %s", (_store, application, stores) => {
  const test = testWith(application, {
    ...stores,
    instances: [{ role: ExecutionRole.Api }, { role: ExecutionRole.Worker }],
  });

  test("the child claimed under a pause starts nothing, and the other instance's worker runs it once after the unpause", async ({
    apps,
    clock,
  }) => {
    const { first, call, claims, claim } = await queued(apps);
    expect(first.role).toBe(ExecutionRole.Api);
    await first.pause(THREAD, { mode: InterruptMode.AfterStep });
    claim();
    await pass(clock, 65);
    expect(claims.length).toBeGreaterThan(0);
    expect(tree.ran).toEqual([]);
    expect(await call).toMatchObject({ status: ExecutionStatus.Paused });

    const unpaused = first.unpause(THREAD);
    unpaused.catch(() => undefined);
    // the parent cannot tell a worker of its own process: the worker finds the child at its next look
    await pass(clock, 35);
    expect(tree.ran).toEqual(CHILD_ONCE);
    expect(await unpaused).toMatchObject({ status: ExecutionStatus.Finished });
  });
});

describe.each([
  ["in memory", FarPausedTreeApplication, {}],
  ["on SQLite", FarPausedTreeSqliteApplication, { storage: "listed" }],
] as const)(
  "a worker lost while its tree is under an AfterStep pause, %s",
  (_store, application, stores) => {
    const test = testWith(application, {
      ...stores,
      instances: [{ role: ExecutionRole.Api }, { role: ExecutionRole.Worker }],
    });

    test("the parent rests, and its look at the child records that the worker was lost", async ({
      apps,
      clock,
      leases,
    }) => {
      const { first, second, call, claim, root } = await queued(apps);
      tree.during.set("pay", (signal) => aborted(signal));
      claim();
      await until(() => tree.ran.includes("pay"), "the child pays");
      await first.pause(THREAD, { mode: InterruptMode.AfterStep });
      leases.freeze(second);
      await pass(clock, 80);

      expect(await call).toMatchObject({ status: ExecutionStatus.Paused });
      const events = await first
        .resolve(ExecutionAuditLogRepository)
        .findAllByTenantIdAndRootExecutionIdOrderByOccurredAt("default", root.rootExecutionId);
      const lost = events.filter(
        (event) =>
          "previousHolderInstanceId" in event && event.executionId !== root.rootExecutionId,
      );
      expect(lost).toMatchObject([
        { previousHolderInstanceId: second.resolve(ApplicationContext).instanceId },
      ]);
    });
  },
);
