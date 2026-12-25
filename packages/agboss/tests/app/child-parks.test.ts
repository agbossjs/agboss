/**
 * #1850 — a queued child's worker is lost while it pays, and the payment run again by the next worker is refused: nobody knows
 * what the first one did, so the child stops before its own `.onError` and its tree is held. After a lift the child goes on
 * from the step, wherever it stands in its tree, whoever runs it.
 */
import { beforeEach, describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { ApplicationContext, ExecutionStatus, HoldReason } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith, type TestLeases } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { ThreadStatus } from "../../src/turns/status-transition.js";
import { seconds } from "../../src/units/index.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { ChildParksApplication, excused, parks } from "./fixtures/child-parks.workflow.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import { letSlowGo, resetBeside } from "./fixtures/remote-effects-lost.workflow.js";
import {
  remoteEffects,
  resetRemoteEffects,
  type PaymentRun,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(ChildParksApplication, {
  instances: 4,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-child-parks";
const HELD: string = ThreadStatus.Held;
const ITEM = { name: "item-1", delay: 0, outcome: "ok" };

interface World {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
  readonly leases: TestLeases;
}

beforeEach(() => {
  resetRemoteEffects();
  resetBeside();
  excused.length = 0;
});

async function pass(clock: VirtualClock, isDone: () => Promise<boolean> | boolean, what: string) {
  await until(async () => {
    await clock.advance(seconds(5));
    await settle();
    return isDone();
  }, what);
}

/** The payment number `count`, once it is under way. */
async function paymentOf(clock: VirtualClock, count: number): Promise<PaymentRun> {
  await pass(clock, () => remoteEffects.payments.length === count, `payment ${String(count)}`);
  const payment = remoteEffects.payments[count - 1];
  if (payment === undefined) throw new Error("no payment");
  return payment;
}

const appOf = (apps: readonly TestApp[], { instanceId }: PaymentRun): TestApp => {
  const found = apps.find((app) => app.get(ApplicationContext).instanceId === instanceId);
  if (found === undefined) throw new Error("no instance pays");
  return found;
};

/** The root's instance runs no child, so that a child's worker can be lost without the root. */
async function started({ apps, clock, leases }: World, start: Class): Promise<TestApp> {
  // ready last: a worker of another instance claims what it queues
  for (const index of [1, 2, 3, 0]) await instance(apps, index).ready();
  const root = instance(apps, 0);
  execute(root, start, ITEM, { threadId: THREAD }).catch(() => undefined);
  const lost = appOf(apps, await paymentOf(clock, 1));
  expect(lost).not.toBe(root);
  leases.freeze(lost);
  return root;
}

const heldIn = async (app: TestApp) => (await app.listHeld({ threadId: THREAD })).items;

async function heldTreeOf(app: TestApp, clock: VirtualClock) {
  await pass(clock, async () => (await heldIn(app)).length > 0, "the tree to be held");
  const [held] = await heldIn(app);
  if (held === undefined) throw new Error("nothing is held");
  return held;
}

const statusesOf = async (app: TestApp): Promise<readonly string[]> =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);

const reached = (app: TestApp, clock: VirtualClock, status: string) =>
  pass(clock, async () => (await statusesOf(app)).at(-1) === status, `the tree ${status}`);

/** The child's worker lost in its payment, and the next one's refused: the tree held before the child took the failure. */
async function parked(world: World, start: Class): Promise<TestApp> {
  const root = await started(world, start);
  (await paymentOf(world.clock, 2)).refuse();
  const held = await heldTreeOf(root, world.clock);
  expect(held).toMatchObject({
    reason: HoldReason.EffectOutcomeUnknown,
    unknownEffects: [{ name: "pay-action", step: "pay-action:1" }],
  });
  expect(held.unknownEffects?.[0]?.executionId).not.toBe(held.executionId);
  expect(excused).toEqual([]);
  expect((await statusesOf(root)).at(-1)).toBe(ThreadStatus.Held);
  // the payment nobody knew of did go through
  remoteEffects.payments[0]?.pay();
  return root;
}

/** The step of the parked child runs once more after a lift. */
async function lifted(root: TestApp, clock: VirtualClock): Promise<PaymentRun> {
  await root.liftHold({ threadId: THREAD });
  return paymentOf(clock, 3);
}

describe("#1850: a queued child whose payment was cut off with its worker, and refused after that", () => {
  for (const [where, { start }] of [
    ["launched by the root", parks.any],
    ["for another worker only", parks.other],
    ["two levels down", parks.below],
  ] as const) {
    test(`${where}: held before its .onError; lifted and refused again, it goes that way`, async ({
      apps,
      clock,
      leases,
    }) => {
      const root = await parked({ apps, clock, leases }, start);
      (await lifted(root, clock)).refuse();

      await reached(root, clock, ExecutionStatus.Finished);
      expect(excused).toEqual(["item-1"]);
      expect(remoteEffects.payments).toHaveLength(3);
      expect(await heldIn(root)).toEqual([]);
      expect((await statusesOf(root)).filter((one) => one === HELD)).toHaveLength(1);
    });
  }

  test("lifted and paid: the child goes on from the payment, and nothing is refunded", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = await parked({ apps, clock, leases }, parks.any.start);
    (await lifted(root, clock)).pay();

    await reached(root, clock, ExecutionStatus.Finished);
    expect(excused).toEqual([]);
    expect(remoteEffects.refunds).toEqual([]);
  });

  test("beside a branch that works on: the branch ends, the join waits for the lift", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = await parked({ apps, clock, leases }, parks.beside.start);
    letSlowGo();
    await clock.advance(seconds(60));
    await settle();
    expect(await statusesOf(root)).not.toContain(ExecutionStatus.Finished);
    (await lifted(root, clock)).refuse();

    await reached(root, clock, ExecutionStatus.Finished);
    expect(excused).toEqual(["item-1"]);
  });

  test("the worker after the lift is lost in the payment as well: held once more, for the new loss", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = await parked({ apps, clock, leases }, parks.any.start);
    const again = appOf(apps, await lifted(root, clock));
    expect(again).not.toBe(root);
    leases.freeze(again);
    (await paymentOf(clock, 4)).refuse();
    expect((await heldTreeOf(root, clock)).unknownEffects).toHaveLength(1);
    remoteEffects.payments[2]?.pay();
    expect(excused).toEqual([]);
  });

  test("a root of its own, lost in the payment before and after the lift: held both times", async ({
    apps,
    clock,
    leases,
  }) => {
    for (const index of [1, 2, 3, 0]) await instance(apps, index).ready();
    execute(instance(apps, 0), parks.alone.start, ITEM, { threadId: THREAD }).catch(
      () => undefined,
    );
    const lost = appOf(apps, await paymentOf(clock, 1));
    leases.freeze(lost);
    (await paymentOf(clock, 2)).refuse();
    const watcher = instance(apps, 3);
    await heldTreeOf(watcher, clock);
    remoteEffects.payments[0]?.pay();
    leases.freeze(appOf(apps, await lifted(watcher, clock)));
    (await paymentOf(clock, 4)).refuse();

    expect((await heldTreeOf(watcher, clock)).unknownEffects).toHaveLength(1);
    expect(excused).toEqual([]);
    remoteEffects.payments[2]?.pay();
  });

  test("stopped while it is parked: nothing runs and nothing is refunded", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = await parked({ apps, clock, leases }, parks.any.start);
    await root.stop(THREAD);

    await reached(root, clock, "stopped");
    expect(excused).toEqual([]);
    expect(remoteEffects.payments).toHaveLength(2);
    expect(remoteEffects.refunds).toEqual([]);
  });

  test("cancelled while it is parked: still held, and the lift ends it without a further step", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = await parked({ apps, clock, leases }, parks.any.start);
    root.cancel(THREAD).catch(() => undefined);
    await clock.advance(seconds(60));
    await settle();
    expect((await statusesOf(root)).at(-1)).toBe(ThreadStatus.Held);
    await root.liftHold({ threadId: THREAD });

    await reached(root, clock, "cancelled");
    expect(excused).toEqual([]);
    expect(remoteEffects.payments).toHaveLength(2);
  });

  test("erased while it is parked: the erasure is held back by the hold, and no step runs", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = await parked({ apps, clock, leases }, parks.any.start);
    const erased = root.eraseData({ threadId: THREAD });
    let isAnswered = false;
    // what may have been paid is a person's to look at first: the erasure names the execution, and waits for the lift
    const refused = expect(
      erased.finally(() => {
        isAnswered = true;
      }),
    ).rejects.toMatchObject({
      code: "erasure.trees-failed",
      message: expect.stringContaining("pay-action") as string,
    });
    await pass(clock, () => isAnswered, "the erasure to answer");
    await refused;
    expect(await heldIn(root)).toHaveLength(1);
    expect(excused).toEqual([]);
    expect(remoteEffects.payments).toHaveLength(2);
  });
});
