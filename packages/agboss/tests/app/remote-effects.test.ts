/**
 * #1850 — a tree cancelled while its queued child pays on another instance: the tree waits for the child's holder, and
 * every payment that was made is refunded once, by the instance that ends the tree. The clock is the test's.
 */
import { beforeEach, describe, expect } from "vitest";
import { ApplicationContext, ExecutionRole, ExecutionStatus } from "../../src/index.js";
import { ExecutionCancelOutcome, executionControlOf } from "../../src/app/execution-control.js";
import { InterruptMode } from "../../src/app/interrupt-types.js";
import { definedOf } from "../../src/infrastructure/clock.js";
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
  failSibling,
  NarrowEffectsApplication,
  PayBelowWorkflowStart,
  PayBesideBelowWorkflowStart,
  PayBesideWorkflowStart,
  PayOneWorkflowStart,
  PayWithinWorkflowStart,
  RemoteEffectsApplication,
  ReportOneWorkflowStart,
  remoteEffects,
  resetRemoteEffects,
  type PaymentRun,
} from "./fixtures/remote-effects.workflow.js";

const test = testWith(RemoteEffectsApplication, {
  instances: 3,
  concurrency: TestConcurrency.Real,
});
/** One instance that runs what it is asked to and claims no queued child. */
const alone = testWith(RemoteEffectsApplication, {
  instances: [{ role: ExecutionRole.Api }],
  concurrency: TestConcurrency.Real,
});
/** The root's instance claims no child: each payment has another instance's only step slot. */
const narrow = testWith(NarrowEffectsApplication, {
  instances: [{ role: ExecutionRole.Api }, {}, {}],
  concurrency: TestConcurrency.Real,
});
const THREAD = "t-remote-effects";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };
const UNKNOWN = "effect-outcome-unknown";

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

/** The thread's statuses, in order. */
const statusesOf = async (app: TestApp): Promise<readonly string[]> =>
  (await app.getStatusHistory(THREAD)).map((change) => change.toStatus);

const told = (code: string): number => logged.filter((entry) => entry.code === code).length;

/** The one warning of a wait that lasts names the action that still runs, so that an operator knows what is owed. */
function waitToldOnce(): void {
  const waits = logged.filter((entry) => entry.code === "compensation.child-still-running");
  expect(waits).toMatchObject([{ message: expect.stringContaining("pay-action") as string }]);
}

interface Paying {
  readonly call: Promise<unknown>;
  readonly payment: PaymentRun;
  /** The instance whose worker pays. */
  readonly worker: TestApp;
  /** An instance that neither pays nor holds the root. */
  readonly other: TestApp;
}

/** The root on the first instance, its child paying on another one. */
async function paying(apps: readonly TestApp[], start: Class): Promise<Paying> {
  const [root, second, third] = [instance(apps, 0), instance(apps, 1), instance(apps, 2)];
  // the root's instance is ready last: a worker of another one claims what it queues
  await second.ready();
  await third.ready();
  await root.ready();
  const call = execute(root, start, ITEM, { threadId: THREAD }).catch((error: unknown) => error);
  await until(() => remoteEffects.payments.length === 1, "the payment under way");
  const [payment] = remoteEffects.payments;
  if (payment === undefined) throw new Error("no payment began");
  const isAt = (app: TestApp): boolean =>
    app.get(ApplicationContext).instanceId === payment.instanceId;
  const worker = [second, third].find(isAt);
  if (worker === undefined) throw new Error("the child runs beside its root");
  return { call, payment, worker, other: worker === second ? third : second };
}

/** `app.cancel`, its rejection kept: nothing it does goes unhandled while the clock moves. */
const cancelled = (app: TestApp): Promise<unknown> =>
  app.cancel(THREAD).catch((error: unknown) => error);

const refundsOnce = (): void => {
  expect(remoteEffects.refunds.map((refund) => refund.paymentId)).toEqual(["payment-item-1"]);
};

describe("#1850: a tree cancelled while its child pays on another instance", () => {
  test("paid after the abort: refunded once, then cancelled", async ({ apps, clock }) => {
    const { call, payment } = await paying(apps, PayOneWorkflowStart);
    payment.signal.addEventListener("abort", payment.pay, { once: true });

    const cancel = cancelled(instance(apps, 0));
    await liveFor(clock, 6);

    expect(await cancel).toEqual({ cancelled: true, isUndoPending: true });
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(remoteEffects.paid).toHaveLength(1);
    refundsOnce();
  });

  test("the signal ignored: neither over nor refunded while it pays, told once; refunded once after", async ({
    apps,
    clock,
  }) => {
    const { call, payment } = await paying(apps, PayOneWorkflowStart);

    const cancel = cancelled(instance(apps, 0));
    // past the compensation timeout, and past the life of a lease nobody renews
    await liveFor(clock, 12);

    expect(payment.signal.aborted).toBe(true);
    expect(await statusesOf(instance(apps, 0))).not.toContain(ExecutionStatus.Cancelled);
    expect(remoteEffects.refunds).toEqual([]);
    waitToldOnce();

    payment.pay();
    await liveFor(clock, 6);

    expect(await cancel).toEqual({ cancelled: true, isUndoPending: true });
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    refundsOnce();
  });

  test("refused after the abort: nothing refunded, cancelled", async ({ apps, clock }) => {
    const { call, payment } = await paying(apps, PayOneWorkflowStart);
    payment.signal.addEventListener("abort", payment.refuse, { once: true });

    const cancel = cancelled(instance(apps, 0));
    await liveFor(clock, 6);

    expect(await cancel).toEqual({ cancelled: true, isUndoPending: true });
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    expect(remoteEffects.refunds).toEqual([]);
  });

  test("a child of the queued child pays: refunded once", async ({ apps, clock }) => {
    const { call, payment } = await paying(apps, PayBelowWorkflowStart);

    const cancel = cancelled(instance(apps, 0));
    await liveFor(clock, 3);
    payment.pay();
    await liveFor(clock, 8);

    expect(await cancel).toEqual({ cancelled: true, isUndoPending: true });
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    refundsOnce();
  });

  test("a child in the worker's own process pays past the timeout: refunded once", async ({
    apps,
    clock,
  }) => {
    const { call, payment } = await paying(apps, PayWithinWorkflowStart);

    const cancel = cancelled(instance(apps, 0));
    await liveFor(clock, 8);
    expect(remoteEffects.refunds).toEqual([]);
    payment.pay();
    await liveFor(clock, 8);

    expect(await cancel).toEqual({ cancelled: true, isUndoPending: true });
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    refundsOnce();
  });

  test("cancelled on two instances at once: refunded once", async ({ apps, clock }) => {
    const { call, payment, other } = await paying(apps, PayOneWorkflowStart);

    const cancels = [cancelled(instance(apps, 0)), cancelled(other)];
    await liveFor(clock, 2);
    payment.pay();
    await liveFor(clock, 6);

    expect(await Promise.all(cancels)).toEqual([
      { cancelled: true, isUndoPending: true },
      { cancelled: true, isUndoPending: true },
    ]);
    expect(await call).toMatchObject({ status: ExecutionStatus.Cancelled });
    refundsOnce();
  });

  test("the root's holder is gone while it waits: another instance ends the tree, refunded once", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = instance(apps, 0);
    const { payment, other } = await paying(apps, PayOneWorkflowStart);
    void cancelled(root);
    await liveFor(clock, 2);

    leases.freeze(root);
    await liveFor(clock, 8);
    expect(await statusesOf(other)).not.toContain(ExecutionStatus.Cancelled);
    payment.pay();
    await liveFor(clock, 10);

    expect(await statusesOf(other)).toContain(ExecutionStatus.Cancelled);
    refundsOnce();
  });

  test("an erasure asked meanwhile waits for the undo: refunded once", async ({ apps, clock }) => {
    const root = instance(apps, 0);
    const { payment } = await paying(apps, PayOneWorkflowStart);
    const cancel = cancelled(root);
    await liveFor(clock, 2);

    const erasure = root.eraseData({ threadId: THREAD });
    await liveFor(clock, 1);
    expect(remoteEffects.refunds).toEqual([]);
    payment.pay();
    await liveFor(clock, 6);

    await cancel;
    await erasure;
    refundsOnce();
  });
});

describe("#1850: the holder of the paying child is gone", () => {
  test("dead while it pays: the tree is held, the action named; lifted, it ends cancelled", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = instance(apps, 0);
    const { payment, worker } = await paying(apps, PayOneWorkflowStart);
    leases.freeze(worker);
    void cancelled(root);
    await liveFor(clock, 8);

    expect((await root.listHeld({ threadId: THREAD })).items).toMatchObject([
      { reason: UNKNOWN, unknownEffects: [{ name: "pay-action" }] },
    ]);
    expect(told("hold.escalation-due")).toBe(1);
    expect(told("hold.policy-failed")).toBe(0);
    expect(await statusesOf(root)).not.toContain(ExecutionStatus.Cancelled);

    await root.liftHold({ threadId: THREAD });
    await liveFor(clock, 8);

    expect(await statusesOf(root)).toContain(ExecutionStatus.Cancelled);
    expect(remoteEffects.refunds).toEqual([]);
    // the test's end: the frozen step returns, so that its instance can close
    payment.refuse();
    leases.thaw(worker);
  });

  test("cut off, it pays all the same: it writes nothing and tells it, and the tree stays held", async ({
    apps,
    clock,
    leases,
  }) => {
    const root = instance(apps, 0);
    const { payment, worker } = await paying(apps, PayOneWorkflowStart);
    leases.freeze(worker);
    void cancelled(root);
    await liveFor(clock, 8);

    payment.pay();
    await settle();
    leases.thaw(worker);
    await liveFor(clock, 4);

    expect(remoteEffects.paid).toHaveLength(1);
    expect(remoteEffects.refunds).toEqual([]);
    expect((await root.listHeld({ threadId: THREAD })).items).toMatchObject([{ reason: UNKNOWN }]);
    expect(told("execution.undo-not-kept")).toBe(1);
  });
});

describe("#1850: a parked tree whose child still pays, ended by its execution's id", () => {
  test("the caller is answered at the bound; refunded once when the child paid, then cancelled", async ({
    apps,
    clock,
  }) => {
    const { call, payment, other } = await paying(apps, PayOneWorkflowStart);
    const pausing = instance(apps, 0).pause(THREAD, { mode: InterruptMode.Immediate });
    await liveFor(clock, 1);
    await pausing;
    const parked = await call;
    expect(parked).toMatchObject({ status: ExecutionStatus.Paused, isExternallyPaused: true });
    const { executionId } = parked as { readonly executionId: string };

    let answer: unknown;
    void definedOf(executionControlOf(other), "the control")
      .cancelExecution({ tenantId: "default", rootExecutionId: executionId, threadId: THREAD })
      .then((outcome) => {
        answer = outcome;
      });
    await liveFor(clock, 6);
    expect(answer).toBe(ExecutionCancelOutcome.Requested);
    expect(remoteEffects.refunds).toEqual([]);

    payment.pay();
    await liveFor(clock, 6);
    refundsOnce();
    expect((await statusesOf(other)).at(-1)).toBe(ExecutionStatus.Cancelled);
  });

  test("the refund refused after the caller was answered: the log tells it", async ({
    apps,
    clock,
  }) => {
    const { call, payment, other } = await paying(apps, PayOneWorkflowStart);
    const pausing = instance(apps, 0).pause(THREAD, { mode: InterruptMode.Immediate });
    await liveFor(clock, 1);
    await pausing;
    const { executionId } = (await call) as { readonly executionId: string };
    const asked = definedOf(executionControlOf(other), "the control").cancelExecution({
      ...{ tenantId: "default", rootExecutionId: executionId, threadId: THREAD },
    });
    await liveFor(clock, 6);
    expect(await asked).toBe(ExecutionCancelOutcome.Requested);
    expect(told("compensation.failed-after-cancel")).toBe(0);

    remoteEffects.isRefundRefused = true;
    payment.pay();
    await liveFor(clock, 6);
    expect(told("compensation.failed-after-cancel")).toBe(1);
  });
});

describe("#1850: the hold of a cancelled tree", () => {
  test("the worker stops while it pays, then the cancel: held once, told once, and nothing takes it up without a lift", async ({
    apps,
    clock,
  }) => {
    const root = instance(apps, 0);
    const { payment, worker } = await paying(apps, PayOneWorkflowStart);
    const closing = worker.close().catch((error: unknown) => error);
    await liveFor(clock, 2);
    const cancel = cancelled(root);
    await liveFor(clock, 20);

    const statuses = await statusesOf(root);
    expect(statuses.filter((status) => status === "held")).toHaveLength(1);
    expect(statuses.at(-1)).toBe("held");
    expect(told("execution.held")).toBe(1);
    payment.refuse();
    await liveFor(clock, 1);
    await Promise.all([cancel, closing]);
  });
});

describe("#1850: a failed join leaves a child that pays on another instance", () => {
  test.for([
    ["the child", PayBesideWorkflowStart],
    ["a child of the queued child", PayBesideBelowWorkflowStart],
  ] as const)(
    "%s pays: told to stop and waited for, refunded once, then the tree goes on",
    async ([, start], { apps, clock }) => {
      const { call, payment } = await paying(apps, start);

      failSibling();
      await liveFor(clock, 3);
      expect(payment.signal.aborted).toBe(true);
      expect(remoteEffects.refunds).toEqual([]);
      payment.pay();
      await liveFor(clock, 6);

      expect(await call).toMatchObject({ status: ExecutionStatus.Finished });
      refundsOnce();
    },
  );

  test("the signal ignored: waited for past the timeout, told once, refunded once when it paid", async ({
    apps,
    clock,
  }) => {
    const { call, payment } = await paying(apps, PayBesideWorkflowStart);
    let isOver = false;
    void call.then(() => (isOver = true));

    failSibling();
    await liveFor(clock, 9);
    expect(isOver).toBe(false);
    waitToldOnce();
    payment.pay();
    await liveFor(clock, 3);

    expect(await call).toMatchObject({ status: ExecutionStatus.Finished });
    refundsOnce();
  });

  test("#1861: in a stopped tree the child given up is not undone", async ({ apps, clock }) => {
    const { call, payment, other } = await paying(apps, PayBesideWorkflowStart);
    const stopping = other
      .stop(THREAD, { mode: InterruptMode.AfterStep })
      .catch((error: unknown) => error);
    await until(async () => (await statusesOf(other)).includes("stopping"), "the stop's mark");

    failSibling();
    await liveFor(clock, 3);
    payment.pay();
    await liveFor(clock, 6);
    await stopping;

    expect(await call).toMatchObject({ status: ExecutionStatus.Stopped });
    expect(remoteEffects.refunds).toEqual([]);
  });

  test("its worker dies: the wait ends with the lease, the tree is held and names the action", async ({
    apps,
    clock,
    leases,
  }) => {
    const { call, payment, worker } = await paying(apps, PayBesideWorkflowStart);
    leases.freeze(worker);
    failSibling();
    await liveFor(clock, 12);

    const { items } = await instance(apps, 0).listHeld({ threadId: THREAD });
    expect(items).toMatchObject([{ reason: UNKNOWN, unknownEffects: [{ name: "pay-action" }] }]);
    expect(remoteEffects.refunds).toEqual([]);
    expect(await call).toMatchObject({ status: ExecutionStatus.Paused });
    payment.refuse();
    leases.thaw(worker);
  });

  // nobody cancelled these trees: what gave the child up is the failed join, in whatever pass it is read (#1850)
  test("held for the lost worker and lifted: the tree goes on past its failed join, never cancelled", async ({
    apps,
    clock,
    leases,
  }) => {
    const { call, payment, worker } = await paying(apps, PayBesideWorkflowStart);
    leases.freeze(worker);
    failSibling();
    await liveFor(clock, 12);
    expect(await call).toMatchObject({ status: ExecutionStatus.Paused });

    await instance(apps, 0).liftHold({ threadId: THREAD });
    await liveFor(clock, 6);

    expect((await statusesOf(instance(apps, 0))).at(-1)).toBe("finished");
    expect(await statusesOf(instance(apps, 0))).not.toContain("cancelled");
    payment.refuse();
    leases.thaw(worker);
  });

  test("the root's instance is lost while it waits: the next one refunds once and goes on past the failed join", async ({
    apps,
    clock,
    leases,
  }) => {
    const { payment, other } = await paying(apps, PayBesideWorkflowStart);
    failSibling();
    await liveFor(clock, 2);
    leases.freeze(instance(apps, 0));
    await liveFor(clock, 12);
    payment.pay();
    await liveFor(clock, 9);

    expect((await statusesOf(other)).at(-1)).toBe("finished");
    expect(await statusesOf(other)).not.toContain("cancelled");
    refundsOnce();
  });

  alone("no worker claimed it: withdrawn at once, not waited for", async ({ app }) => {
    failSibling();
    // the clock never moves: nothing here waits for a look, a lease or the timeout
    const output = await execute(app, PayBesideWorkflowStart, ITEM, { threadId: THREAD });

    expect(output).toMatchObject({ status: ExecutionStatus.Finished });
    expect(remoteEffects.payments).toEqual([]);
    expect(told("compensation.child-still-running")).toBe(0);
  });

  narrow(
    "two parents wait with one step slot each instance: a third execution runs meanwhile",
    async ({ apps, clock }) => {
      const root = instance(apps, 0);
      // in their order: an instance takes its role as it is built
      for (const app of apps) await app.ready();
      const calls = ["a", "b"].map((threadId) =>
        execute(root, PayBesideWorkflowStart, ITEM, { threadId }),
      );
      await liveFor(clock, 1);
      await until(() => remoteEffects.payments.length === 2, "both payments under way");
      failSibling();
      await liveFor(clock, 2);

      const third = await execute(root, ReportOneWorkflowStart, ITEM, { threadId: "c" });
      expect(third).toMatchObject({ status: ExecutionStatus.Finished });
      expect(remoteEffects.refunds).toEqual([]);
      for (const payment of remoteEffects.payments) payment.pay();
      await liveFor(clock, 6);

      expect((await Promise.all(calls)).map((output) => output.status)).toEqual([
        ExecutionStatus.Finished,
        ExecutionStatus.Finished,
      ]);
      expect(remoteEffects.refunds).toHaveLength(2);
    },
  );
});

describe("#1859: the holder of the paying child is gone, and its tree is paused", () => {
  /** Lost while it pays, then paused; the parent's look has taken the child's free lease and given it back. */
  async function restingAfterLoss({
    apps,
    clock,
    leases,
  }: {
    readonly apps: readonly TestApp[];
    readonly clock: VirtualClock;
    readonly leases: { freeze(app: TestApp): void };
  }) {
    const root = instance(apps, 0);
    const lost = await paying(apps, PayOneWorkflowStart);
    leases.freeze(lost.worker);
    void root.pause(THREAD).catch(() => undefined);
    await liveFor(clock, 8);
    expect(await lost.call).toMatchObject({ status: ExecutionStatus.Paused });
    // nobody took the payment up again while the tree rests
    expect(remoteEffects.payments).toHaveLength(1);
    return { root, ...lost };
  }

  test("then cancelled: the tree is held and the action is still named", async ({
    apps,
    clock,
    leases,
  }) => {
    const { root, payment, worker } = await restingAfterLoss({ apps, clock, leases });

    void cancelled(root);
    await liveFor(clock, 8);

    expect((await root.listHeld({ threadId: THREAD })).items).toMatchObject([
      { reason: UNKNOWN, unknownEffects: [{ name: "pay-action" }] },
    ]);
    expect(remoteEffects.payments).toHaveLength(1);
    expect(remoteEffects.refunds).toEqual([]);
    payment.refuse();
    leases.thaw(worker);
  });

  test("then unpaused: the step runs again, the tree finishes and nothing is held", async ({
    apps,
    clock,
    leases,
  }) => {
    const { root, payment, worker } = await restingAfterLoss({ apps, clock, leases });

    const unpaused = root.unpause(THREAD).catch((error: unknown) => error);
    await until(() => remoteEffects.payments.length === 2, "the payment made again");
    remoteEffects.payments[1]?.pay();
    await liveFor(clock, 2);

    expect(await unpaused).toMatchObject({ status: ExecutionStatus.Finished });
    expect((await root.listHeld({ threadId: THREAD })).items).toEqual([]);
    expect(remoteEffects.refunds).toEqual([]);
    payment.refuse();
    leases.thaw(worker);
  });

  test("then unpaused and cancelled while the step runs again: what is paid is refunded once", async ({
    apps,
    clock,
    leases,
  }) => {
    const { root, payment, worker } = await restingAfterLoss({ apps, clock, leases });

    void root.unpause(THREAD).catch(() => undefined);
    await until(() => remoteEffects.payments.length === 2, "the payment made again");
    const cancel = cancelled(root);
    await liveFor(clock, 2);
    remoteEffects.payments[1]?.pay();
    await liveFor(clock, 8);

    expect(await cancel).toEqual({ cancelled: true, isUndoPending: true });
    refundsOnce();
    payment.refuse();
    leases.thaw(worker);
  });
});
