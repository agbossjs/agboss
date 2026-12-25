/**
 * #1850 — a worker lost while its child pays, the child run again by another one, then the tree cancelled. What the lost one
 * had under way was written down by the step's place in the tree. The one that runs it again stops or fails in good order, so
 * that nothing but that note tells of the first payment.
 */
import { beforeEach, describe, expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import type { Class } from "../../src/components/injection.js";
import { ApplicationContext, ExecutionStatus } from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import {
  callTool,
  replyWith,
  TestConcurrency,
  testWith,
  type TestLeases,
} from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import { ItemResultDto, type ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  ConfirmItemTool,
  resetYield,
  YieldReviewerAgent,
  yieldSeen,
} from "./fixtures/remote-child-yield.workflow.js";
import {
  failSlow,
  letSlowGo,
  LostEffectsApplication,
  PayBranchWorkflowStart,
  PayCaughtWorkflowStart,
  PayHandledWorkflowStart,
  PayReviewedWorkflowStart,
  PayRoundsWorkflowStart,
  quickRuns,
  resetBeside,
} from "./fixtures/remote-effects-lost.workflow.js";
import {
  PayOneWorkflowStart,
  remoteEffects,
  resetRemoteEffects,
  type PaymentRun,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(LostEffectsApplication, {
  instances: 3,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-lost-effects";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };

beforeEach(() => {
  resetRemoteEffects();
  resetBeside();
  resetYield();
  resetLogged();
});

/** `steps` times 10 s of the clock: every live holder renews and every worker looks on the way. */
async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

/** The payment number `count`, once it is under way, and the instance that makes it: not the root's for the first one. */
async function paymentOf(apps: readonly TestApp[], count: number) {
  await until(() => remoteEffects.payments.length === count, `payment ${String(count)} under way`);
  const payment = remoteEffects.payments[count - 1];
  const worker = apps.find((app) => app.get(ApplicationContext).instanceId === payment?.instanceId);
  if (payment === undefined || worker === undefined || (count === 1 && worker === apps[0]))
    throw new Error("the child pays beside its root");
  return { payment, worker };
}

/** The root on the first instance, whose workers are ready last: another instance claims what it queues. */
async function started(apps: readonly TestApp[], start: Class): Promise<TestApp> {
  const root = instance(apps, 0);
  await instance(apps, 1).ready();
  await instance(apps, 2).ready();
  await root.ready();
  execute(root, start, ITEM, { threadId: THREAD }).catch(() => undefined);
  return root;
}

interface World {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
  readonly leases: TestLeases;
}

/** The worker of payment `count` is lost while it pays, and another one runs the step again. */
async function lostAt({ apps, clock, leases }: World, count: number) {
  const lost = await paymentOf(apps, count);
  leases.freeze(lost.worker);
  await liveFor(clock, 8);
  await until(() => remoteEffects.payments.length === count + 1, "the step run again");
  return lost;
}

/** The tree is cancelled; the payment under way hears of it and pays nothing. */
async function cancelledWhile(root: TestApp, clock: VirtualClock, again: PaymentRun) {
  again.signal.addEventListener("abort", again.refuse, { once: true });
  root.cancel(THREAD).catch(() => undefined);
  await liveFor(clock, 8);
}

/** The effects the held tree names, by action. */
const named = async (root: TestApp): Promise<readonly string[]> =>
  (await root.listHeld({ threadId: THREAD })).items.flatMap(({ unknownEffects = [] }) =>
    unknownEffects.map((effect) => effect.name),
  );

/** The test's end: the frozen steps return, so that their instances can close. */
function ended({ leases }: World, lost: readonly { payment: PaymentRun; worker: TestApp }[]): void {
  letSlowGo();
  for (const { payment, worker } of lost) {
    payment.refuse();
    leases.thaw(worker);
  }
}

describe("#1850: a payment whose worker was lost, and the step run again", () => {
  test("told to stop: the first payment is named once", async ({ apps, clock, leases }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayOneWorkflowStart);
    const lost = await lostAt(world, 1);
    await cancelledWhile(root, clock, (await paymentOf(apps, 2)).payment);

    expect(await named(root)).toEqual(["pay-action"]);
    expect(remoteEffects.refunds).toEqual([]);
    ended(world, [lost]);
  });

  test("it pays: refunded once, nothing unknown", async ({ apps, clock, leases }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayOneWorkflowStart);
    const lost = await lostAt(world, 1);
    const { payment } = await paymentOf(apps, 2);
    payment.signal.addEventListener("abort", payment.pay, { once: true });
    root.cancel(THREAD).catch(() => undefined);
    await liveFor(clock, 8);

    expect(await named(root)).toEqual([]);
    expect(remoteEffects.refunds).toHaveLength(1);
    const statuses = (await root.getStatusHistory(THREAD)).map((change) => change.toStatus);
    expect(statuses).toContain(ExecutionStatus.Cancelled);
    ended(world, [lost]);
  });

  test("a pause and an unpause between: named once", async ({ apps, clock, leases }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayOneWorkflowStart);
    const lost = await lostAt(world, 1);
    const parked = (await paymentOf(apps, 2)).payment;
    parked.signal.addEventListener("abort", parked.refuse, { once: true });
    await root.pause(THREAD, { mode: InterruptMode.Immediate });
    await liveFor(clock, 3);
    expect(parked.signal.aborted).toBe(true);
    root.unpause(THREAD).catch(() => undefined);
    await liveFor(clock, 8);
    await cancelledWhile(root, clock, (await paymentOf(apps, 3)).payment);

    expect(await named(root)).toEqual(["pay-action"]);
    ended(world, [lost]);
  });

  test("a branch, one beside it ended before the loss and one after: named once", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayBranchWorkflowStart);
    const lost = await lostAt(world, 1);
    letSlowGo();
    await settle();
    await cancelledWhile(root, clock, (await paymentOf(apps, 2)).payment);

    expect(quickRuns()).toBe(1);
    expect(await named(root)).toEqual(["pay-item-action"]);
    ended(world, [lost]);
  });

  test("run again and refused, its error taken by the parent: still named, the tree does not go on", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayCaughtWorkflowStart);
    const lost = await lostAt(world, 1);
    (await paymentOf(apps, 2)).payment.refuse();
    await liveFor(clock, 8);

    expect(await named(root)).toEqual(["pay-action"]);
    expect(remoteEffects.refunds).toEqual([]);
    ended(world, [lost]);
  });

  test("a branch run again and stopped by one that failed: named once", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayBranchWorkflowStart);
    const lost = await lostAt(world, 1);
    const { payment } = await paymentOf(apps, 2);
    payment.signal.addEventListener("abort", payment.refuse, { once: true });
    failSlow();
    await liveFor(clock, 8);

    expect(payment.signal.aborted).toBe(true);
    expect(await named(root)).toEqual(["pay-item-action"]);
    ended(world, [lost]);
  });

  test("a launch visited twice: the success of its first round settles nothing of the second", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayRoundsWorkflowStart);
    (await paymentOf(apps, 1)).payment.pay();
    const lost = await lostAt(world, 2);
    await cancelledWhile(root, clock, (await paymentOf(apps, 3)).payment);

    expect(quickRuns()).toBe(2);
    expect(remoteEffects.refunds).toHaveLength(1);
    expect(await named(root)).toEqual(["pay-item-action"]);
    ended(world, [lost]);
  });

  test("run again and refused, its error taken by the child itself: named, the tree does not finish", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayHandledWorkflowStart);
    const lost = await lostAt(world, 1);
    (await paymentOf(apps, 2)).payment.refuse();
    await liveFor(clock, 8);

    expect(await named(root)).toEqual(["pay-action"]);
    const statuses = (await root.getStatusHistory(THREAD)).map((change) => change.toStatus);
    expect(statuses).not.toContain(ExecutionStatus.Finished);
    expect(remoteEffects.refunds).toEqual([]);
    ended(world, [lost]);
  });

  test("the second worker lost as well: named once, not twice", async ({ apps, clock, leases }) => {
    const world = { apps, clock, leases };
    const root = await started(apps, PayOneWorkflowStart);
    const first = await lostAt(world, 1);
    const second = await paymentOf(apps, 2);
    leases.freeze(second.worker);
    // the second one may be the root's own instance: the one left ends the tree
    const left = apps.find((app) => app !== first.worker && app !== second.worker) ?? root;
    left.cancel(THREAD).catch(() => undefined);
    await liveFor(clock, 12);

    expect(await named(left)).toEqual(["pay-action"]);
    ended(world, [first, second]);
  });

  test("after a person's answer: named once", async ({ apps, clock, leases, mockModel }) => {
    const world = { apps, clock, leases };
    mockModel(YieldReviewerAgent).respondWith((request) =>
      request.kind === "chat" && request.messages.some((line) => line.role === "tool")
        ? replyWith(ItemResultDto, { name: "ask" })
        : callTool(ConfirmItemTool, { name: "ask" }),
    );
    const root = await started(apps, PayReviewedWorkflowStart);
    await until(() => yieldSeen.pauseIds.length === 1, "the person asked");
    await liveFor(clock, 1);
    const [pauseId = ""] = yieldSeen.pauseIds;
    root.resume({ pauseId, decision: { approved: true } }).catch(() => undefined);
    const lost = await lostAt(world, 1);
    await cancelledWhile(root, clock, (await paymentOf(apps, 2)).payment);

    expect(await named(root)).toEqual(["pay-reviewed-action"]);
    ended(world, [lost]);
  });
});
