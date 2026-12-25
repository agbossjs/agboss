/**
 * #1850 — a tree is not over while its child on another instance may still pay, but nobody who asked for its end hangs for
 * that: `app.cancel` and `app.close` come back, the tree is seen to be ending, and what is owed is undone without a new call.
 */
import { beforeEach, describe, expect } from "vitest";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { listExecutionsIn } from "../../src/application/execution-listing.js";
import {
  ApplicationContext,
  ExecutionError,
  ExecutionHistoryRepository,
  ExecutionStatus,
} from "../../src/index.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { ThreadStatus } from "../../src/turns/status-transition.js";
import { seconds } from "../../src/units/index.js";
import type { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  PayOneWorkflowStart,
  RemoteEffectsApplication,
  remoteEffects,
  resetRemoteEffects,
  type PaymentRun,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(RemoteEffectsApplication, {
  instances: 3,
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-remote-callers";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };

beforeEach(() => {
  resetRemoteEffects();
  resetLogged();
});

/** `steps` times 10 s of the clock: every live holder renews and every worker looks on the way. */
async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

/** The root on the first instance, its child paying on another one: the payment ignores its signal. */
async function paying(apps: readonly TestApp[]): Promise<PaymentRun> {
  for (const index of [1, 2, 0]) await instance(apps, index).ready();
  execute(instance(apps, 0), PayOneWorkflowStart, ITEM, { threadId: THREAD }).catch(
    () => undefined,
  );
  await until(() => remoteEffects.payments.length === 1, "the payment under way");
  const [payment] = remoteEffects.payments;
  if (payment === undefined) throw new Error("no payment began");
  return payment;
}

const statusesOf = async (app: TestApp): Promise<readonly string[]> =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);

/** What `app.listExecutions` answers with: a test's application does not carry the call. */
const listed = (app: TestApp) => listExecutionsIn(app.resolve(ExecutionHistoryRepository), {});

/** The tree is listed as an execution that is not over, and its thread as ending. */
async function seenEnding(app: TestApp, status = "running"): Promise<void> {
  const { items } = await listed(app);
  expect(items).toMatchObject([{ status }]);
  expect((await statusesOf(app)).at(-1)).toBe(ThreadStatus.Cancelling);
  expect(remoteEffects.refunds).toEqual([]);
}

/** The payment succeeds: nobody asks for anything again, and it is refunded once. */
async function paidThenRefunded(app: TestApp, clock: VirtualClock, payment: PaymentRun) {
  payment.pay();
  await liveFor(clock, 10);
  expect(remoteEffects.refunds).toHaveLength(1);
  expect((await statusesOf(app)).at(-1)).toBe(ExecutionStatus.Cancelled);
}

describe("#1850: whoever ends a tree whose child pays elsewhere gets an answer", () => {
  test("app.cancel of a running tree answers at once", async ({ apps, clock }) => {
    const root = instance(apps, 0);
    const payment = await paying(apps);

    // the clock stands still: the call waits for nothing
    expect(await root.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
    await liveFor(clock, 12);
    await seenEnding(root);
    await paidThenRefunded(root, clock, payment);
  });

  test("app.cancel from an instance that does not hold the tree answers at once", async ({
    apps,
    clock,
  }) => {
    const other = instance(apps, 1);
    const payment = await paying(apps);

    expect(await other.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
    await liveFor(clock, 12);
    await seenEnding(other);
    await paidThenRefunded(other, clock, payment);
  });

  test("app.close comes back at its bound: another instance undoes what is owed", async ({
    apps,
    clock,
  }) => {
    const other = instance(apps, 1);
    const payment = await paying(apps);
    await instance(apps, 0).cancel(THREAD);
    await liveFor(clock, 1);

    let isClosed = false;
    const close = instance(apps, 0)
      .close({ timeout: seconds(20) })
      .then(() => {
        isClosed = true;
      });
    await liveFor(clock, 3);
    expect(isClosed).toBe(true);
    await close;
    await liveFor(clock, 6);
    await seenEnding(other);
    await paidThenRefunded(other, clock, payment);
  });
});

/** A tree paused while its child pays, the payment deaf to its signal: it rests, and the payment goes on. */
async function resting({
  apps,
  clock,
}: {
  readonly apps: readonly TestApp[];
  readonly clock: VirtualClock;
}) {
  const root = instance(apps, 0);
  const payment = await paying(apps);
  await root.pause(THREAD, { mode: InterruptMode.Immediate });
  await liveFor(clock, 2);
  expect((await statusesOf(root)).at(-1)).toBe(ThreadStatus.ExternallyPaused);
  return { root, payment };
}

/** What a cancel answered or rejected with, once it did. */
function asked(root: TestApp): { readonly answers: unknown[] } {
  const answers: unknown[] = [];
  root.cancel(THREAD).then(
    (output) => answers.push(output),
    (error: unknown) => answers.push(error),
  );
  return { answers };
}

const lateFailures = () =>
  logged.filter((line) => line.code === "compensation.failed-after-cancel").length;

describe("#1850: app.cancel of a tree at rest answers at compensationTimeout", () => {
  test("the payment comes later: isUndoPending, refunded without a new call", async ({
    apps,
    clock,
  }) => {
    const { root, payment } = await resting({ apps, clock });
    const { answers } = asked(root);

    await liveFor(clock, 2);
    expect(answers).toEqual([]);
    await liveFor(clock, 2);
    expect(answers).toEqual([{ cancelled: true, isUndoPending: true }]);
    // its record is written when it rests or ends
    await seenEnding(root, "paused");
    await paidThenRefunded(root, clock, payment);
    expect(lateFailures()).toBe(0);
  });

  test("the payment comes in time: refunded before the answer, nothing pending", async ({
    apps,
    clock,
  }) => {
    const { root, payment } = await resting({ apps, clock });
    const { answers } = asked(root);

    await liveFor(clock, 1);
    payment.pay();
    await liveFor(clock, 1);
    expect(answers).toEqual([{ cancelled: true, isUndoPending: false }]);
    expect(remoteEffects.refunds).toHaveLength(1);
  });

  test("the refund is refused in time: the call rejects", async ({ apps, clock }) => {
    const { root, payment } = await resting({ apps, clock });
    remoteEffects.isRefundRefused = true;
    const { answers } = asked(root);

    payment.pay();
    await liveFor(clock, 2);
    expect(answers).toEqual([expect.any(ExecutionError.CompensationFailed)]);
    expect(lateFailures()).toBe(0);
  });

  test("the refund is refused after the answer: the record and the log say so", async ({
    apps,
    clock,
  }) => {
    const { root, payment } = await resting({ apps, clock });
    remoteEffects.isRefundRefused = true;
    const { answers } = asked(root);
    await liveFor(clock, 4);
    expect(answers).toEqual([{ cancelled: true, isUndoPending: true }]);

    payment.pay();
    await liveFor(clock, 6);
    expect(answers).toHaveLength(1);
    expect((await statusesOf(root)).at(-1)).toBe(ThreadStatus.Failed);
    expect((await listed(root)).items).toMatchObject([
      {
        status: "failed",
        error: { code: "execution.compensation-failed" },
        compensations: [{ compensated: { nodeId: "pay-action" }, status: "failed" }],
      },
    ]);
    expect(lateFailures()).toBe(1);
  });

  test("the worker is lost after the answer: the tree is held, the payment named", async ({
    apps,
    clock,
    leases,
  }) => {
    const { root, payment } = await resting({ apps, clock });
    const { answers } = asked(root);
    await liveFor(clock, 4);
    expect(answers).toEqual([{ cancelled: true, isUndoPending: true }]);

    const worker = apps.find(
      (app) => app.get(ApplicationContext).instanceId === payment.instanceId,
    );
    if (worker === undefined || worker === root) throw new Error("the child pays beside its root");
    leases.freeze(worker);
    await liveFor(clock, 8);
    expect((await root.listHeld({ threadId: THREAD })).items).toMatchObject([
      { reason: "effect-outcome-unknown", unknownEffects: [{ name: "pay-action" }] },
    ]);
    expect(answers).toHaveLength(1);
    expect(lateFailures()).toBe(1);
    payment.refuse();
    leases.thaw(worker);
  });

  test("the canceller is lost after the answer: another instance refunds, with no new call", async ({
    apps,
    clock,
    leases,
  }) => {
    const { root, payment } = await resting({ apps, clock });
    const { answers } = asked(root);
    await liveFor(clock, 4);
    expect(answers).toEqual([{ cancelled: true, isUndoPending: true }]);

    leases.freeze(root);
    await liveFor(clock, 8);
    await paidThenRefunded(instance(apps, 1), clock, payment);
    leases.thaw(root);
    await liveFor(clock, 2);
    expect(remoteEffects.refunds).toHaveLength(1);
  });
});
