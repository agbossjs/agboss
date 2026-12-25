/**
 * #1850 beside #1882 — a tree is paused while its queued child pays on another instance, and that instance is lost. The parent's look
 * at whether anyone runs the child is the first take of the child's lease after the loss, the only one the store tells of it: the look
 * writes down what was under way, so that the cancel of the paused tree holds it with the payment's name.
 */
import { beforeEach, expect } from "vitest";
import { ApplicationContext, HoldReason } from "../../src/index.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds, type Milliseconds } from "../../src/units/index.js";
import type { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { execute } from "../helpers/flow.js";
import { resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  PayOneWorkflowStart,
  RemoteEffectsApplication,
  remoteEffects,
  resetRemoteEffects,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(RemoteEffectsApplication, {
  instances: 3,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-paused-child-loss";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };

beforeEach(() => {
  resetRemoteEffects();
  resetLogged();
});

async function live(clock: VirtualClock, steps: number, step: Milliseconds): Promise<void> {
  for (let done = 0; done < steps; done += 1) {
    await clock.advance(step);
    await settle();
  }
}

/** The root on the first instance, its child paying on another one; `other` neither pays nor holds the root. */
async function paying(apps: readonly TestApp[]) {
  const [root, second, third] = [instance(apps, 0), instance(apps, 1), instance(apps, 2)];
  // the root's instance is ready last: a worker of another one claims what it queues
  await second.ready();
  await third.ready();
  await root.ready();
  void execute(root, PayOneWorkflowStart, ITEM, { threadId: THREAD }).catch(() => undefined);
  await until(() => remoteEffects.payments.length === 1, "the payment under way");
  const [payment] = remoteEffects.payments;
  if (payment === undefined) throw new Error("no payment began");
  const isWorker = (app: TestApp): boolean =>
    app.get(ApplicationContext).instanceId === payment.instanceId;
  expect(isWorker(root)).toBe(false);
  return isWorker(second)
    ? { payment, worker: second, other: third }
    : { payment, worker: third, other: second };
}

for (const isPaid of [true, false])
  for (const step of [seconds(1), seconds(10)])
    test(`#1882: the child's worker is lost under a pause (looks every ${String(step / 1000)} s), its payment ${isPaid ? "made" : "refused"} unseen: the cancel holds the tree with its name`, async ({
      apps,
      clock,
      leases,
    }) => {
      const { payment, worker, other } = await paying(apps);
      void other.pause(THREAD, { mode: InterruptMode.AfterStep }).catch(() => undefined);
      await live(clock, 2, seconds(10));
      leases.freeze(worker);
      await live(clock, 80_000 / step, step);
      if (isPaid) payment.pay();
      else payment.refuse();
      await settle();
      void other.cancel(THREAD).catch(() => undefined);
      await live(clock, 12, seconds(10));

      const { items } = await other.listHeld({ threadId: THREAD });
      leases.thaw(worker);

      expect(items.map((item) => item.reason)).toEqual([HoldReason.EffectOutcomeUnknown]);
      expect(items.flatMap((item) => item.unknownEffects ?? [])).toMatchObject([
        { name: "pay-action" },
      ]);
    });
