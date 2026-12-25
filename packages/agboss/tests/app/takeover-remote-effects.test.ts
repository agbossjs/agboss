/**
 * #1878 with #1850: a tree is held for its lost processes, and for an effect nobody can tell the outcome of. The two holds are one
 * slot of the tree, and the lift of the first acknowledges nothing of the second.
 */
import { beforeEach, describe, expect } from "vitest";
import { Application } from "../../src/application/application.js";
import { ApplicationContext, HoldReason, ThreadStatus } from "../../src/index.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { hours, seconds } from "../../src/units/index.js";
import { TEST_BUDGETS } from "../flow/fixtures/budgets.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  PayingHandledWorkflow,
  PayingHandledWorkflowStart,
  resetBeside,
} from "./fixtures/remote-effects-lost.workflow.js";
import {
  failSibling,
  PayBesideWorkflow,
  PayBesideWorkflowStart,
  remoteEffects,
  resetRemoteEffects,
  returnRefunds,
} from "./fixtures/remote-effects.workflow.js";

@Application({
  name: "takeover-effects-application",
  version: "1.0.0",
  workflows: [PayingHandledWorkflow, PayBesideWorkflow],
  budgets: TEST_BUDGETS,
  retention: { executionRecords: hours(1) },
  executionLimits: { compensationTimeout: hours(1) },
})
class TakeoverEffectsApplication {}

const test = testWith(TakeoverEffectsApplication, {
  instances: 5,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-takeover-effects";
const ITEM = { name: "item-1", delay: 0, outcome: "ok" };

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

const instanceOf = (apps: readonly TestApp[], id: string | undefined): TestApp => {
  const found = apps.find((app) => app.get(ApplicationContext).instanceId === id);
  if (found === undefined) throw new Error(`no instance ${String(id)}`);
  return found;
};

/** The hold of the tree, once it has one, as `app` lists it. */
async function heldTree(app: TestApp, clock: VirtualClock) {
  const items = async () => (await app.listHeld({ threadId: THREAD })).items;
  await pass(clock, async () => (await items()).length > 0, "the tree to be held");
  return (await items())[0];
}

const isFinished = async (app: TestApp): Promise<boolean> =>
  (await app.getStatusHistory(THREAD)).some((change) => change.toStatus === ThreadStatus.Finished);

describe("#1878, #1850: held for its lost processes", () => {
  test("lifted, and the payment is refused after that: held again, for what the lost ones may have paid", async ({
    apps,
    clock,
    leases,
  }) => {
    for (const app of apps) await app.ready();
    execute(instance(apps, 0), PayingHandledWorkflowStart, ITEM, { threadId: THREAD }).catch(
      () => undefined,
    );
    const lost = new Set<TestApp>();
    for (const count of [1, 2, 3]) {
      await pass(clock, () => remoteEffects.payments.length === count, `payment ${String(count)}`);
      const app = instanceOf(apps, remoteEffects.payments.at(-1)?.instanceId);
      leases.freeze(app);
      lost.add(app);
    }
    const alive = apps.find((app) => !lost.has(app));
    if (alive === undefined) throw new Error("no instance is alive");
    expect(await heldTree(alive, clock)).toMatchObject({ reason: HoldReason.TakeoverLimit });
    expect(remoteEffects.payments).toHaveLength(3);

    await alive.liftHold({ threadId: THREAD });
    await pass(clock, () => remoteEffects.payments.length === 4, "the payment after the lift");
    remoteEffects.payments.at(-1)?.refuse();

    expect(await heldTree(alive, clock)).toMatchObject({
      reason: HoldReason.EffectOutcomeUnknown,
      unknownEffects: [{ name: "pay-action" }],
    });
    expect(remoteEffects.refunds).toEqual([]);
    // the test's end: the frozen steps return, so that their instances can close
    for (const payment of remoteEffects.payments) payment.refuse();
    for (const app of lost) leases.thaw(app);
  });

  test("in the refund of a child its failed join left: held at the third, and refunded after the lift", async ({
    apps,
    clock,
    leases,
  }) => {
    for (const app of apps) await app.ready();
    execute(instance(apps, 0), PayBesideWorkflowStart, ITEM, { threadId: THREAD }).catch(
      () => undefined,
    );
    await until(() => remoteEffects.payments.length === 1, "the payment under way");
    remoteEffects.isRefundStuck = true;
    failSibling();
    await clock.advance(seconds(5));
    await settle();
    remoteEffects.payments[0]?.pay();
    const lost = new Set<TestApp>();
    for (const count of [1, 2, 3]) {
      await pass(clock, () => remoteEffects.refunds.length === count, `refund ${String(count)}`);
      const app = instanceOf(apps, remoteEffects.refunds.at(-1)?.instanceId);
      leases.freeze(app);
      lost.add(app);
    }
    const alive = apps.find((app) => !lost.has(app));
    if (alive === undefined) throw new Error("no instance is alive");
    expect(await heldTree(alive, clock)).toMatchObject({ reason: HoldReason.TakeoverLimit });
    expect(remoteEffects.refunds).toHaveLength(3);

    remoteEffects.isRefundStuck = false;
    await alive.liftHold({ threadId: THREAD });
    await pass(clock, () => isFinished(alive), "the tree to finish");

    expect(remoteEffects.refunds).toHaveLength(4);
    expect(new Set(remoteEffects.refunds.map((refund) => refund.key)).size).toBe(1);
    returnRefunds();
    for (const app of lost) leases.thaw(app);
  });
});
