/**
 * #1850 — while a tree waits for a payment of its child on another instance, its record says what is owed
 * (`ExecutionHistoryRecord.owedEffects`): from any instance, across a takeover, and no longer once it is settled. It is a
 * report: the undo never waits for it.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { getExecutionIn, listExecutionsIn } from "../../src/application/execution-listing.js";
import { ChildExecutionQueueRepository, ExecutionHistoryRepository } from "../../src/index.js";
import { ExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { TestConcurrency, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { seconds } from "../../src/units/index.js";
import type { ItemDto } from "../flow/runtime/fixtures/fan-out.workflow.js";
import { execute } from "../helpers/flow.js";
import { logged, resetLogged } from "../helpers/log.js";
import { until } from "../helpers/until.js";
import { instance, settle } from "./fixtures/fence-takeover.js";
import {
  failSibling,
  PayBesideWorkflowStart,
  PayOneWorkflowStart,
  RemoteEffectsApplication,
  remoteEffects,
  resetRemoteEffects,
  UnkeptEffectsApplication,
  type PaymentRun,
} from "./fixtures/remote-effects.workflow.js";

const OPTIONS = { instances: 3, concurrency: TestConcurrency.Real } as const;
const test = testWith(RemoteEffectsApplication, OPTIONS);
const unkept = testWith(UnkeptEffectsApplication, OPTIONS);
const THREAD = "t-owed";
const ITEM: ItemDto = { name: "item-1", delay: 0, outcome: "ok" };

beforeEach(() => {
  resetRemoteEffects();
  resetLogged();
});

async function liveFor(clock: VirtualClock, steps: number): Promise<void> {
  for (let step = 0; step < steps; step += 1) {
    await clock.advance(seconds(10));
    await settle();
  }
}

/** The root on the first instance, its child paying on another one: the payment ignores its signal. */
async function paying(
  apps: readonly TestApp[],
  start: typeof PayOneWorkflowStart | typeof PayBesideWorkflowStart = PayOneWorkflowStart,
): Promise<PaymentRun> {
  for (const index of [1, 2, 0]) await instance(apps, index).ready();
  execute(instance(apps, 0), start, ITEM, { threadId: THREAD }).catch(() => undefined);
  await until(() => remoteEffects.payments.length === 1, "the payment under way");
  const [payment] = remoteEffects.payments;
  if (payment === undefined) throw new Error("no payment began");
  return payment;
}

/** The one execution an instance lists. */
async function listed(app: TestApp) {
  const { items } = await listExecutionsIn(app.resolve(ExecutionHistoryRepository), {});
  expect(items).toHaveLength(1);
  const [record] = items;
  if (record === undefined) throw new Error("nothing is listed");
  return record;
}

const PAYMENT_OWED = [{ name: "pay-action", executionId: expect.any(String) as string }];

describe("#1850: the record of a tree that ends says what it still owes", () => {
  test("a cancelled tree: named on every instance while the child pays, gone once it is refunded", async ({
    apps,
    clock,
  }) => {
    const payment = await paying(apps);
    const root = instance(apps, 0);
    expect(await listed(root)).not.toHaveProperty("owedEffects");

    await root.cancel(THREAD);
    await liveFor(clock, 1);
    for (const app of apps)
      expect(await listed(app)).toMatchObject({ status: "running", owedEffects: PAYMENT_OWED });
    const { executionId, owedEffects } = await listed(root);
    expect(owedEffects?.[0]?.executionId).not.toBe(executionId);

    payment.pay();
    await liveFor(clock, 4);
    expect(remoteEffects.refunds).toHaveLength(1);
    const ended = await listed(root);
    expect(ended.status).toBe("cancelled");
    expect(ended).not.toHaveProperty("owedEffects");
  });

  test("the canceller is lost: the record says it on, and the next holder takes it away", async ({
    apps,
    clock,
    leases,
  }) => {
    const payment = await paying(apps);
    const root = instance(apps, 0);
    const other = instance(apps, 1);
    await root.cancel(THREAD);
    await liveFor(clock, 1);

    leases.freeze(root);
    await liveFor(clock, 8);
    expect(await listed(other)).toMatchObject({ owedEffects: PAYMENT_OWED });
    payment.pay();
    await liveFor(clock, 8);
    expect(remoteEffects.refunds).toHaveLength(1);
    leases.thaw(root);
    await liveFor(clock, 2);
    const ended = await listed(other);
    expect(ended.status).toBe("cancelled");
    expect(ended).not.toHaveProperty("owedEffects");
  });

  test("a failed join gives the child up: named while the tree waits, gone when it goes on", async ({
    apps,
    clock,
  }) => {
    const payment = await paying(apps, PayBesideWorkflowStart);
    const root = instance(apps, 0);
    failSibling();
    await liveFor(clock, 1);
    expect(await listed(root)).toMatchObject({ status: "running", owedEffects: PAYMENT_OWED });

    payment.pay();
    await liveFor(clock, 4);
    expect(remoteEffects.refunds).toHaveLength(1);
    const ended = await listed(root);
    expect(ended.status).toBe("finished");
    expect(ended).not.toHaveProperty("owedEffects");
  });

  test("a listing reads the history once and nothing else; what the stores compare is not shown", async ({
    apps,
    clock,
  }) => {
    const payment = await paying(apps);
    const root = instance(apps, 0);
    await root.cancel(THREAD);
    await liveFor(clock, 1);

    const history = root.resolve(ExecutionHistoryRepository);
    const spies = [
      vi.spyOn(history, "query"),
      vi.spyOn(history, "findByTenantIdAndExecutionId"),
      vi.spyOn(root.resolve(ChildExecutionQueueRepository), "findAllByTenantIdAndRootExecutionId"),
      vi.spyOn(root.resolve(ExecutionTreeRepository), "findByIdInTree"),
    ];
    const record = await listed(root);
    expect(spies.map((spy) => spy.mock.calls.length)).toEqual([1, 0, 0, 0]);
    for (const spy of spies) spy.mockRestore();
    expect(record).not.toHaveProperty("owedEffectReports");
    const one = await getExecutionIn(history, record.executionId, record.tenantId);
    expect(one).toEqual(record);
    payment.pay();
    await liveFor(clock, 4);
  });
});

describe("#1850: the report holds up nothing", () => {
  test("a store that refuses it: one warning, the payment refunded all the same", async ({
    apps,
    clock,
  }) => {
    const payment = await paying(apps);
    const root = instance(apps, 0);
    const history = root.resolve(ExecutionHistoryRepository);
    vi.spyOn(history, "recordOwedEffects").mockRejectedValue(new Error("the store is away"));

    expect(await root.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
    await liveFor(clock, 1);
    expect(logged.filter((line) => line.code === "execution-history.failed")).toHaveLength(1);
    payment.pay();
    await liveFor(clock, 4);
    expect(remoteEffects.refunds).toHaveLength(1);
    expect((await listed(root)).status).toBe("cancelled");
  });

  test("a store that never answers it: the payment refunded all the same", async ({
    apps,
    clock,
  }) => {
    const payment = await paying(apps);
    const root = instance(apps, 0);
    const history = root.resolve(ExecutionHistoryRepository);
    const written = vi
      .spyOn(history, "recordOwedEffects")
      .mockReturnValue(new Promise(() => undefined));

    await root.cancel(THREAD);
    await liveFor(clock, 1);
    expect(written).toHaveBeenCalledTimes(1);
    payment.pay();
    await liveFor(clock, 4);
    expect(remoteEffects.refunds).toHaveLength(1);
    expect((await listed(root)).status).toBe("cancelled");
  });

  unkept("an application that keeps no history writes none", async ({ apps, clock }) => {
    const payment = await paying(apps);
    const root = instance(apps, 0);
    const written = vi.spyOn(root.resolve(ExecutionHistoryRepository), "recordOwedEffects");

    expect(await root.cancel(THREAD)).toEqual({ cancelled: true, isUndoPending: true });
    await liveFor(clock, 1);
    payment.pay();
    await liveFor(clock, 4);
    expect(remoteEffects.refunds).toHaveLength(1);
    expect(written).not.toHaveBeenCalled();
  });
});
