/**
 * #1850 — a join fails while a child of the child it gives up has paid, or pays: whoever finishes the undo of the given-up
 * child refunds the payment below it, once, though nobody enters the execution that paid again. The clock is the test's.
 */
import { beforeEach, describe, expect } from "vitest";
import { ApplicationContext } from "../../src/index.js";
import type { Class } from "../../src/components/injection.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import type { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  besideBranch,
  besideDeeper,
  besideDone,
  besideHere,
  besideQueued,
  besideWorker,
  EffectsBelowApplication,
  lingering,
} from "./fixtures/effects-below.workflow.js";
import {
  failSibling,
  remoteEffects,
  resetRemoteEffects,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(EffectsBelowApplication, {
  instances: 3,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-effects-below";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };

beforeEach(() => {
  resetRemoteEffects();
  resetLogged();
  lingering.length = 0;
});
/** The deaf steps return, so that their instances close. */
const letGo = (): void => {
  for (const go of lingering) go();
};

/** `steps` times 10 s of the clock: every live holder renews and every worker looks on the way. */
async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

/** The root started on the first instance, a payment under way below it; the instance that pays. */
async function paying(apps: readonly TestApp[], start: Class): Promise<TestApp> {
  // the root's instance is ready last: a worker of another one claims what it queues
  for (const index of [1, 2, 0]) await instance(apps, index).ready();
  void execute(instance(apps, 0), start, ITEM, { threadId: THREAD }).catch(() => undefined);
  await until(() => remoteEffects.payments.length === 1, "the payment under way");
  const [payment] = remoteEffects.payments;
  const payer = apps.find((app) => app.get(ApplicationContext).instanceId === payment?.instanceId);
  if (payer === undefined) throw new Error("no instance pays");
  return payer;
}

const pay = (): void => remoteEffects.payments[0]?.pay();

/** Paid, and a step after the payment works on. */
async function paidAndLingers(): Promise<void> {
  pay();
  await until(() => lingering.length === 1, "the step after the payment");
}

const statusesOf = async (app: TestApp): Promise<readonly string[]> =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);

/** Refunded once, and the tree went on past its failed join. */
async function refundedOnce(app: TestApp): Promise<void> {
  expect(remoteEffects.refunds.map((refund) => refund.paymentId)).toEqual(["payment-item-1"]);
  expect((await statusesOf(app)).at(-1)).toBe("finished");
  expect(await statusesOf(app)).not.toContain("cancelled");
}

describe("#1850: a payment below the child a failed join gives up", () => {
  test.for([
    ["the child's own child", besideQueued.start],
    ["one level deeper", besideDeeper.start],
  ] as const)(
    "%s pays, queued, when the root's instance is lost: the next one refunds once",
    async ([, start], { apps, clock, leases }) => {
      await paying(apps, start);
      failSibling();
      await liveFor(clock, 2);
      leases.freeze(instance(apps, 0));
      await liveFor(clock, 8);
      pay();
      await liveFor(clock, 14);

      await refundedOnce(instance(apps, 1));
    },
  );

  test("the instance that pays is lost as well: the tree is held and names the action", async ({
    apps,
    clock,
    leases,
  }) => {
    const payer = await paying(apps, besideQueued.start);
    const other = payer === instance(apps, 1) ? instance(apps, 2) : instance(apps, 1);
    failSibling();
    await liveFor(clock, 2);
    leases.freeze(instance(apps, 0));
    leases.freeze(payer);
    await liveFor(clock, 20);

    const { items } = await other.listHeld({ threadId: THREAD });
    expect(items).toMatchObject([
      { reason: "effect-outcome-unknown", unknownEffects: [{ name: "pay-action" }] },
    ]);
    remoteEffects.payments[0]?.refuse();
  });

  test("a lost worker pays after the last look and the tree's end: nothing of the tree changes, the log names it", async ({
    apps,
    clock,
    leases,
  }) => {
    const payer = await paying(apps, besideQueued.start);
    const other = payer === instance(apps, 1) ? instance(apps, 2) : instance(apps, 1);
    failSibling();
    await liveFor(clock, 2);
    leases.freeze(payer);
    await liveFor(clock, 10);
    const [held] = (await other.listHeld({ threadId: THREAD })).items;
    await other.liftHold({ executionId: held?.executionId ?? "" });
    await liveFor(clock, 4);
    const before = await statusesOf(other);
    expect(before.at(-1)).toBe("finished");

    resetLogged();
    leases.thaw(payer);
    pay();
    await liveFor(clock, 4);

    expect(remoteEffects.paid).toHaveLength(1);
    expect(remoteEffects.refunds).toEqual([]);
    expect(await statusesOf(other)).toEqual(before);
    const told = logged.filter((entry) => entry.code === "execution.undo-not-kept");
    expect(told).toMatchObject([{ message: expect.stringContaining("pay-action") as string }]);
  });

  test.for([
    ["the lower child works on", besideHere.start],
    ["the lower child finished, its payment moved up", besideDone.start],
  ] as const)(
    "paid in the root's own process, %s, the undo cut: the next instance refunds once",
    async ([, start], { apps, clock, leases }) => {
      await paying(apps, start);
      await paidAndLingers();
      failSibling();
      await liveFor(clock, 1);
      // the undo waits for the deaf step when its instance is lost
      expect(remoteEffects.refunds).toEqual([]);
      leases.freeze(instance(apps, 0));
      await liveFor(clock, 14);
      letGo();

      await refundedOnce(instance(apps, 1));
    },
  );

  test("the next instance's refund is refused: the tree fails, its join's side path does not take it", async ({
    apps,
    clock,
    leases,
  }) => {
    await paying(apps, besideHere.start);
    await paidAndLingers();
    failSibling();
    await liveFor(clock, 1);
    remoteEffects.isRefundRefused = true;
    leases.freeze(instance(apps, 0));
    await liveFor(clock, 14);
    letGo();

    expect(remoteEffects.refunds.length).toBeGreaterThan(0);
    expect((await statusesOf(instance(apps, 1))).at(-1)).toBe("failed");
  });

  test("the worker is lost after a child in its process paid: the root's instance refunds once", async ({
    apps,
    clock,
    leases,
  }) => {
    const worker = await paying(apps, besideWorker.start);
    expect(worker).not.toBe(instance(apps, 0));
    await paidAndLingers();
    leases.freeze(worker);
    failSibling();
    await liveFor(clock, 14);
    letGo();

    await refundedOnce(instance(apps, 0));
  });

  test("the worker pays in a branch of its own join: waited for, refunded once", async ({
    apps,
    clock,
  }) => {
    await paying(apps, besideBranch.start);
    failSibling();
    await liveFor(clock, 3);
    expect((await statusesOf(instance(apps, 0))).at(-1)).toBe("running");
    pay();
    await liveFor(clock, 6);

    await refundedOnce(instance(apps, 0));
  });

  test("the worker lives and undoes its own child: refunded once", async ({ apps, clock }) => {
    await paying(apps, besideWorker.start);
    await paidAndLingers();
    failSibling();
    await liveFor(clock, 2);
    lingering[0]?.();
    await liveFor(clock, 12);

    await refundedOnce(instance(apps, 0));
  });
});
