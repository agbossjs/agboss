/**
 * #1859, #1861 — the corners of a queued child in a tree asked to rest or to end: the store does not answer when the marks are
 * read, the tree is unpaused while the child is claimed, a claim lands inside a cancel, one request follows another, a child
 * beside the parked one still works, and the parent's instance is lost between the child's rest and its own.
 */
import { AsyncResource } from "node:async_hooks";
import { afterEach, beforeEach, describe, expect, vi } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import {
  ApplicationContext,
  ExecutionLeaseRepository,
  ExecutionRecordStatus,
  RootExecutionQueueRepository,
} from "../../src/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { kill, levers } from "../infrastructure/fixtures/recovery.workflow.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import { settle } from "./fixtures/fence-takeover.js";
import {
  ask,
  bothReady,
  claimsOf,
  countOf,
  ENDS,
  followed,
  gateOf,
  marksOf,
  nameOf,
  ownOf,
  pass,
  passUntil,
  recordOf,
  started,
  STORES,
  THREAD,
  type Asked,
  type Followed,
  type Store,
} from "./fixtures/queued-child.js";
import {
  ChildStart,
  queued,
  resetQueued,
  SiblingsStart,
} from "./fixtures/queued-child.workflow.js";

sqliteFilePerTest();
beforeEach(() => {
  resetQueued();
  levers.dead.clear();
});
afterEach(() => {
  levers.dead.clear();
  vi.restoreAllMocks();
});

const PAUSE = { kind: "pause", mode: InterruptMode.AfterStep } as const;
const CANCEL = { kind: "cancel" } as const;

/** The tree at the moment its child is queued and nobody may claim it. */
async function withQueuedChild(store: Store, apps: readonly TestApp[]) {
  const [first, second] = await bothReady(apps);
  const claims = claimsOf(store, false);
  const call = started(first, ChildStart);
  await until(() => claims.saved > 0, "the queued child");
  return { first, second, claims, call };
}

const askFor = (app: TestApp, { kind, mode }: Asked, reason: string): Promise<unknown> => {
  if (kind === "cancel") return app.cancel(THREAD, { reason });
  const options = { reason, ...(mode === undefined ? {} : { mode }) };
  return kind === "pause" ? app.pause(THREAD, options) : app.stop(THREAD, options);
};

/** Unpaused, and gone to its end as an unpaused run would. */
async function expectFinished(app: TestApp, clock: VirtualClock, limit = 15): Promise<void> {
  const unpaused = followed(app.unpause(THREAD));
  expect(await passUntil(clock, () => unpaused.status() !== "pending")).toBeLessThan(limit);
  expect(unpaused.status()).toBe("finished");
  expect(countOf("charged")).toBe(1);
}

const stepsRan = (): readonly string[] => queued.ran.filter((name) => !name.endsWith("-refund"));

/** Each of `names` ran once. */
function expectOnce(names: readonly string[]): void {
  expect(names.map((name) => [name, countOf(name)])).toEqual(names.map((name) => [name, 1]));
}

describe.each(STORES)("#1859: the corners of a queued child's marks ($store)", (store) => {
  const test = testWith(store.application, { storage: "listed", instances: 2 });
  const parallel = testWith(store.application, {
    storage: "listed",
    instances: 2,
    concurrency: TestConcurrency.Real,
  });

  test("the marks cannot be read at the claim: no step starts, no loop of claims, and the child goes on once the store answers", async ({
    apps,
    clock,
  }) => {
    const { call, claims } = await withQueuedChild(store, apps);
    const marks = marksOf(store);
    marks.isDown = true;
    claims.isOpen = true;
    await pass(clock, 12);
    expect(marks.failed).toBeGreaterThan(0);
    expect(queued.ran).toEqual(["root-deposit"]);
    expect(claims.claims).toBeLessThan(10);
    expect(call.status()).toBe("pending");

    marks.isDown = false;
    expect(await passUntil(clock, () => call.status() !== "pending")).toBeLessThan(62);
    expect(call.status()).toBe("finished");
    expectOnce(["charged"]);
  });

  test("the marks cannot be read before a further step: the charge does not start, and is made once afterwards", async ({
    apps,
    clock,
  }) => {
    const [first] = await bothReady(apps);
    const claims = claimsOf(store, true);
    const marks = marksOf(store);
    queued.during.set("first", () => {
      marks.isDown = true;
      return Promise.resolve();
    });
    const call = started(first, ChildStart);
    await until(() => marks.failed > 0, "the read before the charge");
    await pass(clock, 6);
    expect(queued.ran).toEqual(["root-deposit", "leaf-deposit", "first"]);
    expect(claims.claims).toBeLessThan(10);

    marks.isDown = false;
    await passUntil(clock, () => call.status() !== "pending");
    expect(call.status()).toBe("finished");
    expectOnce(["first", "charged", "last"]);
  });

  test("unpaused while a worker claims the child and still sees the pause: the child is not lost", async ({
    apps,
    clock,
  }) => {
    const { first, second, claims } = await withQueuedChild(store, apps);
    void ask(second, PAUSE);
    await settle();
    const markedOf = ownOf(store.leases, "markedOf");
    let unpaused: Followed | undefined;
    // an operator's call: never made from inside the step that reads, whose LangGraph run it would go on in
    const operator = new AsyncResource("operator");
    vi.spyOn(store.leases, "markedOf").mockImplementation(async function (
      this: typeof store.leases,
      ...args
    ) {
      const seen = await markedOf.apply(this as never, args);
      if (claims.claims > 0 && unpaused === undefined) {
        unpaused = operator.runInAsyncScope(() => followed(first.unpause(THREAD)));
        await settle();
      }
      return seen;
    });
    claims.isOpen = true;
    await passUntil(clock, () => (unpaused?.status() ?? "pending") !== "pending");
    expect(unpaused?.status()).toBe("finished");
    expect(await recordOf(second)).toBe("answered");
    expectOnce(["first", "charged", "last", "received"]);
  });

  test("a root of the queue rests AfterStep: its place in the queue and its lease are free, read from the stores", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    const step = gateOf();
    queued.during.set("first", () => step.opened);
    const { executionId } = await first.enqueue(ChildStart, { note: "order" } as never, {
      threadId: THREAD,
    });
    await until(() => queued.ran.includes("first"), "the child's step");
    const placeOf = async () =>
      (
        await second
          .resolve(RootExecutionQueueRepository)
          .findByTenantIdAndExecutionId("default", executionId)
      )?.status;
    const leases = second.resolve(ExecutionLeaseRepository);
    const isLeaseFree = async (): Promise<boolean> => {
      const taken = await leases.acquire("default", executionId, seconds(1));
      if (taken !== undefined) await leases.release(taken);
      return taken !== undefined;
    };

    void ask(second, PAUSE);
    await settle();
    expect(await placeOf()).toBe(ExecutionRecordStatus.Running);
    step.open();
    await pass(clock, 3);

    expect(await placeOf()).toBe(ExecutionRecordStatus.Paused);
    expect(await isLeaseFree()).toBe(true);
    expect(stepsRan()).toEqual(["root-deposit", "leaf-deposit", "first"]);
    await expectFinished(first, clock);
    expectOnce(["first", "last", "received"]);
  });

  test.for([PAUSE, ...ENDS])(
    "%j while the child is queued: the operator's reason is in the call's answer and in the history",
    async (asked, { apps, clock }) => {
      const reason = "fraud case 17";
      const [first, second] = await bothReady(apps);
      const claims = claimsOf(store, false);
      const call = execute(first, ChildStart, { note: "order" }, { threadId: THREAD });
      await until(() => claims.saved > 0, "the queued child");
      void askFor(second, asked, reason);
      // the waiting parent looks every second, the tree's watch every ten
      await pass(clock, 12, 1);

      expect(await call).toMatchObject({ reason });
      const history = await second.getStatusHistory(THREAD);
      expect(history.at(-1)).toMatchObject({ reason });
    },
  );

  test("both instances unpause at once: the child is run once", async ({ apps, clock }) => {
    const { first, second, claims, call } = await withQueuedChild(store, apps);
    void ask(second, PAUSE);
    claims.isOpen = true;
    await pass(clock, 3);
    expect(call.status()).toBe("paused");

    const both = [followed(first.unpause(THREAD)), followed(second.unpause(THREAD))];
    await passUntil(clock, () => both.every((each) => each.status() !== "pending"));
    await pass(clock, 3);
    expect(await recordOf(second)).toBe("answered");
    expectOnce(["leaf-deposit", "first", "charged", "last", "received"]);
  });

  test("a claim between the cancel's mark and the withdrawal of the queued child: no step of it starts, each deposit is given back once", async ({
    apps,
    clock,
  }) => {
    const { second, claims, call } = await withQueuedChild(store, apps);
    const withdraw = ownOf(store.queue, "withdrawByTenantIdAndExecutionIdIfQueued");
    vi.spyOn(store.queue, "withdrawByTenantIdAndExecutionIdIfQueued").mockImplementation(
      async function (this: typeof store.queue, ...args) {
        if (!claims.isOpen) {
          claims.isOpen = true;
          // not awaited to its end: the cancel that withdraws is one of those the clock waits for
          void clock.advance(seconds(10));
          await until(() => claims.claims > 0, "the claim inside the cancel");
        }
        return withdraw.apply(this as never, args);
      },
    );
    void ask(second, CANCEL);
    await pass(clock, 6);
    // claimed inside the cancel, and no loop of claims after it
    expect(claims.claims).toBeGreaterThan(0);
    expect(claims.claims).toBeLessThan(4);
    expect(call.status()).toBe("cancelled");
    expect(queued.ran).toEqual(["root-deposit", "root-refund"]);
  });

  for (const next of ENDS)
    test(`paused, then ${nameOf(next)}: the parked child is not run again and the tree ends as asked`, async ({
      apps,
      clock,
    }) => {
      const [first, second] = await bothReady(apps);
      queued.during.set("first", () => ask(second, PAUSE));
      const call = started(first, ChildStart);
      await until(() => countOf("first") === 1, "the child's first step");
      await pass(clock, 3);
      expect(call.status()).toBe("paused");

      const answer = followed(ask(second, next));
      await pass(clock, 6);
      expect(answer.status()).not.toContain("threw");
      expect(stepsRan()).toEqual(["root-deposit", "leaf-deposit", "first"]);
      const isStop = next.kind === "stop";
      expect(await recordOf(second)).toBe(isStop ? "stopped" : "cancelled");
      const refunds = isStop ? 0 : 1;
      expect([countOf("root-refund"), countOf("leaf-refund")]).toEqual([refunds, refunds]);
    });

  test("stopped, then cancelled while the child's step runs: no step starts, and what is undone is undone once", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    const step = gateOf();
    queued.during.set("first", () => step.opened);
    const call = started(first, ChildStart);
    await until(() => countOf("first") === 1, "the child's first step");
    void ask(second, { kind: "stop", mode: InterruptMode.AfterStep });
    await settle();
    void ask(second, CANCEL);
    await settle();
    step.open();
    await pass(clock, 6);
    expect(["stopped", "cancelled"]).toContain(call.status());
    expect(stepsRan()).toEqual(["root-deposit", "leaf-deposit", "first"]);
    const refunds = call.status() === "cancelled" ? 1 : 0;
    expect([countOf("root-refund"), countOf("leaf-refund")]).toEqual([refunds, refunds]);
  });

  parallel(
    "a child beside the parked one is at work: its step ends as it would, and only then the tree rests",
    async ({ apps, clock }) => {
      const [first, second] = await bothReady(apps);
      const brother = gateOf();
      const leaf = gateOf();
      queued.during.set("brother-first", () => brother.opened);
      queued.during.set("first", () => leaf.opened);
      const call = started(first, SiblingsStart);
      await until(
        () => ["brother-first", "first", "beside"].every((name) => countOf(name) === 1),
        "both children at work",
      );
      void ask(second, PAUSE);
      await settle();
      leaf.open();
      await pass(clock, 3);
      // the leaf rests, its brother's step is neither aborted nor given up
      expect(countOf("charge")).toBe(0);
      expect(call.status()).toBe("pending");

      brother.open();
      await pass(clock, 3);
      expect(call.status()).toBe("paused");
      expect(countOf("brother-last")).toBe(0);
      await expectFinished(second, clock);
      expectOnce(["leaf-deposit", "first", "brother-first", "brother-last", "last", "joined"]);
    },
  );
});

describe("#1859: the parent's instance is lost between its child's rest and its own", () => {
  const test = testWith(STORES[1].application, { storage: "listed", instances: 2 });

  test("an unpause on another instance still finishes the tree, and nothing is charged twice", async ({
    apps,
    clock,
  }) => {
    const [first, second] = await bothReady(apps);
    const step = gateOf();
    queued.during.set("first", () => step.opened);
    started(first, ChildStart);
    await until(() => countOf("first") === 1, "the child's first step");
    void ask(second, PAUSE);
    await settle();
    // lost before its next look: its lease is renewed no more, and it takes none
    kill(first.resolve(ApplicationContext).instanceId);
    step.open();
    await pass(clock, 12);
    expect(countOf("charge")).toBe(0);

    await expectFinished(second, clock, 120);
    expectOnce(["root-deposit", "leaf-deposit", "last", "received"]);
  });
});
