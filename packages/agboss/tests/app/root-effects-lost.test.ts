/**
 * #1850 — the instance of a root is lost while a step of its own process pays, and another instance takes the tree. A second
 * run that succeeds settles it, whatever the first one did. One that fails says nothing of the first: the tree is held before
 * its `.onError` or its end takes that failure. A step without an undo, and one the tree never runs again, are looked at too.
 */
import { beforeEach, describe, expect } from "vitest";
import type { Class } from "../../src/components/injection.js";
import { Application } from "../../src/application/application.js";
import { ApplicationContext, ExecutionStatus, HoldReason } from "../../src/index.js";
import { ThreadStatus } from "../../src/turns/status-transition.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith, type TestLeases } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  failSlow,
  letSlowGo,
  PayingBranchWorkflow,
  PayingBranchWorkflowStart,
  PayingHandledWorkflow,
  PayingHandledWorkflowStart,
  resetBeside,
} from "./fixtures/remote-effects-lost.workflow.js";
import {
  PayingWorkflow,
  PayingWorkflowStart,
  remoteEffects,
  resetRemoteEffects,
  type PaymentRun,
} from "./fixtures/remote-effects.workflow.js";

@Application({
  name: "root-effects-application",
  version: "1.0.0",
  workflows: [PayingWorkflow, PayingHandledWorkflow, PayingBranchWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
})
class RootEffectsApplication {}

const test = testWith(RootEffectsApplication, {
  instances: 2,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-root-effects";
const ITEM = { name: "item-1", delay: 0, outcome: "ok" };

interface World {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
  readonly leases: TestLeases;
}

beforeEach(() => {
  resetRemoteEffects();
  resetBeside();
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

/** `start` runs on the first instance, which is lost in its payment; `end` lets the lost step return. */
async function lostIn({ apps, clock, leases }: World, start: Class) {
  const [first, second] = [instance(apps, 0), instance(apps, 1)];
  await Promise.all([first.ready(), second.ready()]);
  execute(first, start, ITEM, { threadId: THREAD }).catch(() => undefined);
  await until(() => remoteEffects.payments.length === 1, "the payment under way");
  const [lost] = remoteEffects.payments;
  expect(lost?.instanceId).toBe(first.get(ApplicationContext).instanceId);
  leases.freeze(first);
  return {
    second,
    end: () => {
      letSlowGo();
      lost?.refuse();
      leases.thaw(first);
    },
  };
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

const statusReached = (app: TestApp, clock: VirtualClock, status: string) =>
  pass(clock, async () => (await statusesOf(app)).includes(status), `the tree ${status}`);

describe("#1850: a root's own payment whose instance was lost", () => {
  for (const [end, start] of [
    ["its .onError", PayingHandledWorkflowStart],
    ["its end as failed", PayingWorkflowStart],
  ] as const)
    test(`run again and refused: held before ${end}, by action and step`, async ({
      apps,
      clock,
      leases,
    }) => {
      const world = { apps, clock, leases };
      const { second, end: letGo } = await lostIn(world, start);
      (await paymentOf(clock, 2)).refuse();

      const held = await heldTreeOf(second, clock);
      expect(held).toMatchObject({
        reason: HoldReason.EffectOutcomeUnknown,
        unknownEffects: [
          { name: "pay-action", executionId: held.executionId, step: "pay-action:1" },
        ],
      });
      const statuses = await statusesOf(second);
      expect(statuses.at(-1)).toBe(ThreadStatus.Held);
      expect(statuses).not.toContain(ExecutionStatus.Finished);
      expect(statuses).not.toContain(ThreadStatus.Failed);
      expect(remoteEffects.refunds).toEqual([]);
      letGo();
    });

  test("held, then lifted: the step runs once more, and its refusal goes its way", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const { second, end } = await lostIn(world, PayingHandledWorkflowStart);
    (await paymentOf(clock, 2)).refuse();
    const { executionId } = await heldTreeOf(second, clock);
    await second.liftHold({ executionId });

    (await paymentOf(clock, 3)).refuse();
    await statusReached(second, clock, ExecutionStatus.Finished);
    expect(await heldIn(second)).toEqual([]);
    end();
  });

  test("stopped before it could run again: held with the payment named, and only a second stop ends the tree", async ({
    apps,
    clock,
    leases,
  }) => {
    const { second, end } = await lostIn({ apps, clock, leases }, PayingWorkflowStart);
    const stopping = second.stop(THREAD).catch(() => undefined);

    const { unknownEffects } = await heldTreeOf(second, clock);
    expect(unknownEffects).toMatchObject([{ name: "pay-action", step: "pay-action:1" }]);
    expect(await statusesOf(second)).not.toContain(ExecutionStatus.Stopped);
    expect(remoteEffects.payments).toHaveLength(1);
    expect(remoteEffects.refunds).toEqual([]);
    await stopping;

    await second.stop(THREAD);
    await statusReached(second, clock, ExecutionStatus.Stopped);
    expect(remoteEffects.refunds).toEqual([]);
    end();
  });

  test("run again and paid: no hold, the tree finishes", async ({ apps, clock, leases }) => {
    const world = { apps, clock, leases };
    const { second, end } = await lostIn(world, PayingWorkflowStart);
    (await paymentOf(clock, 2)).pay();

    await statusReached(second, clock, ExecutionStatus.Finished);
    expect(await heldIn(second)).toEqual([]);
    expect(remoteEffects.refunds).toEqual([]);
    end();
  });

  test("a branch run again and refused: held", async ({ apps, clock, leases }) => {
    const world = { apps, clock, leases };
    const { second, end } = await lostIn(world, PayingBranchWorkflowStart);
    (await paymentOf(clock, 2)).refuse();

    const { unknownEffects } = await heldTreeOf(second, clock);
    expect(unknownEffects).toMatchObject([{ name: "pay-item-action", step: "pay-item-action:1" }]);
    expect(remoteEffects.refunds).toEqual([]);
    end();
  });

  test("the branch beside it, without an undo, run again and failed: no hold for it", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const { second, end } = await lostIn(world, PayingBranchWorkflowStart);
    (await paymentOf(clock, 2)).pay();
    await clock.advance(seconds(5));
    await settle();
    failSlow();

    await statusReached(second, clock, ThreadStatus.Failed);
    expect(await heldIn(second)).toEqual([]);
    expect(remoteEffects.refunds).toHaveLength(1);
    end();
  });

  test("cancelled before it is run again: held and named, though nobody ran it since", async ({
    apps,
    clock,
    leases,
  }) => {
    const world = { apps, clock, leases };
    const { second, end } = await lostIn(world, PayingWorkflowStart);
    second.cancel(THREAD).catch(() => undefined);

    const { unknownEffects } = await heldTreeOf(second, clock);
    expect(unknownEffects).toMatchObject([{ name: "pay-action", step: "pay-action:1" }]);
    expect(remoteEffects.payments).toHaveLength(1);
    end();
  });
});
