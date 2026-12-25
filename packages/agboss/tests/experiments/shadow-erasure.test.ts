/**
 * #1665 (review B4): a shadow belongs to the tree it mirrors. An erasure of that tree's owner refuses one that is not queued yet,
 * withdraws one that waits, and stops and waits for one that runs — nothing of the person is kept or sent to a model after it.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { shadowSlotsKeyOf } from "../../src/application/shadow-dispatcher.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import {
  ExperimentRepository,
  type StickyPinKey,
} from "../../src/infrastructure/experiment.repository.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { RateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import { erasedOn, erasedWhileAtWork } from "../helpers/erased.js";
import {
  AnswerDto,
  held,
  ran,
  resetRan,
  VariantAgent,
  VariantApplication,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";

beforeEach(resetRan);

const test = testWith(VariantApplication, {
  // built in this order, each by its first `ready()`: the worker last
  instances: [
    { role: ExecutionRole.Ingress },
    { role: ExecutionRole.Api },
    { role: ExecutionRole.Worker },
  ],
});

const task = { text: "a person's private text", limit: 3 } as never;
const OWNER = { ownerId: "gone" };

function partsOf(apps: readonly TestApp[]) {
  const [ingress, api, worker] = apps;
  if (ingress === undefined || worker === undefined || api === undefined)
    throw new Error("three instances");
  return { ingress, worker, api };
}

async function mirroredBy(app: TestApp): Promise<string> {
  const service = experimentsOfApp(app)?.service;
  if (service === undefined) throw new Error("the app is built");
  const { experimentId } = await service.create({
    ...{ name: "mirrored", workflow: "variant-workflow", tenantScope: "default" },
    ...{ mode: ExperimentMode.ShadowMirror, control: { profile: "test" } },
    shadowQueueTtl: minutes(1),
    variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
  });
  return experimentId;
}

/** What became of each shadow the app queues, in their order. */
function shadowsOf(app: TestApp): { id: string; kind: string }[] {
  const queue = app.resolve(RootExecutionQueueRepository);
  const enqueue = queue.enqueue.bind(queue);
  const seen: { id: string; kind: string }[] = [];
  queue.enqueue = async (root) => {
    const outcome = await enqueue(root);
    if (root.isShadowDryRun === true) seen.push({ id: root.executionId, kind: outcome.kind });
    return outcome;
  };
  return seen;
}

const firstOf = async (seen: readonly { id: string }[]): Promise<string> => {
  await expect.poll(() => seen.length).toBe(1);
  return seen[0]?.id ?? "";
};

const rowOf = (app: TestApp, executionId: string) =>
  app.resolve(RootExecutionQueueRepository).findByTenantIdAndExecutionId("default", executionId);

const recordOf = (app: TestApp, executionId: string) =>
  app.resolve(ExecutionRecordRepository).findByTenantIdAndRunId("default", executionId);

const ended = (app: TestApp, executionId: string, status: string | undefined) =>
  expect.poll(async () => (await rowOf(app, executionId))?.status, { timeout: 8000 }).toBe(status);

describe("#1665: an erasure and the shadows of its trees", () => {
  test("a shadow dispatched behind an erasure that has erased its source is refused and gives its slot back", async ({
    apps,
  }) => {
    const { ingress, api } = partsOf(apps);
    await ingress.ready();
    await api.ready();
    const experimentId = await mirroredBy(ingress);
    const limits = ingress.resolve(RateLimitRepository);
    const acquire = limits.acquire.bind(limits);
    let open = (): void => undefined;
    const gate = new Promise<void>((resolve) => (open = resolve));
    limits.acquire = async (...args) => {
      await gate;
      return acquire(...args);
    };
    const seen = shadowsOf(ingress);

    await ingress.enqueue(VariantStart, task, OWNER);
    // the slot is asked for all the while: the clock stands still, or that call would run into its own timeout
    const erasure = await erasedWhileAtWork(api, OWNER);
    open();
    const id = await firstOf(seen);

    expect((await erasure.completed()).status).toBe("completed");
    expect(seen).toEqual([{ id, kind: "erased" }]);
    expect(await rowOf(ingress, id)).toBeUndefined();
    await expect
      .poll(async () => await acquire(shadowSlotsKeyOf(experimentId), 1, seconds(1)))
      .toBeDefined();
  });

  test("a shadow that waits is withdrawn with its source and leaves no record", async ({
    apps,
  }) => {
    const { ingress, worker, api } = partsOf(apps);
    await ingress.ready();
    await api.ready();
    await mirroredBy(ingress);
    const seen = shadowsOf(ingress);
    await ingress.enqueue(VariantStart, task, OWNER);
    const id = await firstOf(seen);
    expect((await rowOf(ingress, id))?.status).toBe("queued");
    const appended: string[] = [];
    const records = api.resolve(ExecutionRecordRepository);
    const append = records.appendIfRunAbsent.bind(records);
    records.appendIfRunAbsent = (turn, ...rest) => {
      appended.push(String(turn.runId));
      return append(turn, ...rest);
    };

    expect((await erasedOn(api, OWNER)).status).toBe("completed");

    expect(await rowOf(api, id)).toBeUndefined();
    expect(appended).not.toContain(id);
    await worker.ready();
    expect(ran).toEqual([]);
  });

  test("a shadow that runs is stopped and waited for before anything is erased", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    held.isOn = true;
    const { ingress, worker, api } = partsOf(apps);
    await ingress.ready();
    await api.ready();
    await mirroredBy(ingress);
    const seen = shadowsOf(ingress);
    const live = await ingress.enqueue(VariantStart, task, OWNER);
    const id = await firstOf(seen);
    await worker.ready();
    await ended(worker, live.executionId, "answered");
    await expect.poll(() => held.waiting).toBe(1);

    const stuck = await api.eraseData(OWNER, { undoDrainTimeout: seconds(0) });
    expect(stuck).toMatchObject({ status: "blocked-by-undo", unfinishedUndo: [id] });
    expect((await rowOf(api, id))?.ownerId).toBe("gone");

    // second by second: a look of the sweep goes on with the erasure once the shadow has stopped, within this very lease
    const status = async () => (await rowOf(api, id))?.status;
    for (
      let left = EXECUTION_LEASE / seconds(1);
      left > 0 && (await status()) === ExecutionRecordStatus.Running;
      left--
    )
      await clock.advance(seconds(1));
    expect(await status()).toBe("cancelled");
    expect(held.aborted).toBe(1);
    // the claim of the request that gave up is over
    await clock.advance(minutes(5));
    await expect.poll(async () => (await erasedOn(api, OWNER)).status).toBe("completed");
    expect(await rowOf(api, id)).toBeUndefined();
    expect(await recordOf(api, id)).toBeUndefined();
  });

  test("a running shadow whose worker died holds no erasure up", async ({ apps }) => {
    const { ingress, api } = partsOf(apps);
    await ingress.ready();
    await api.ready();
    await mirroredBy(ingress);
    const seen = shadowsOf(ingress);
    const live = await ingress.enqueue(VariantStart, task, OWNER);
    const id = await firstOf(seen);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    await queue.withdrawQueuedByExecutionId("default", live.executionId);
    expect((await queue.claimNextQueued())?.executionId).toBe(id);

    const report = await erasedOn(api, OWNER, { undoDrainTimeout: seconds(0) });

    // neither the shadow nor its source, withdrawn before it began, is waited for
    expect(report).toMatchObject({ status: "completed", unfinishedUndo: [] });
    expect(await rowOf(api, id)).toBeUndefined();
  });

  test("a shadow runs as long as its worker holds it, past the time one may wait and the first lease", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    held.isOn = true;
    const { ingress, api, worker } = partsOf(apps);
    await ingress.ready();
    await api.ready();
    const experimentId = await mirroredBy(ingress);
    const seen = shadowsOf(ingress);
    await ingress.enqueue(VariantStart, task);
    const id = await firstOf(seen);
    await worker.ready();
    await expect.poll(() => held.waiting).toBe(1);

    for (let step = 0; step < 14; step += 1) await clock.advance(seconds(5));
    expect((await rowOf(worker, id))?.status).toBe("running");
    const key = shadowSlotsKeyOf(experimentId);
    expect(await worker.resolve(RateLimitRepository).acquire(key, 1, seconds(1))).toBeUndefined();

    await experimentsOfApp(worker)?.service.abort(experimentId);
    await clock.advance(EXECUTION_LEASE);
    await ended(worker, id, "cancelled");
    expect(held.aborted).toBe(1);
  });

  test("no pin is written for a root whose owner's erasure opened while it was routed", async ({
    apps,
  }) => {
    const { ingress, api } = partsOf(apps);
    await ingress.ready();
    await api.ready();
    await experimentsOfApp(ingress)?.service.create({
      ...{ name: "split", workflow: "variant-workflow", tenantScope: "default" },
      ...{ mode: ExperimentMode.ProfileSplit, control: { profile: "test" }, stickyBy: "thread" },
      variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
    });
    await ingress.enqueue(VariantStart, task, OWNER);
    // the instance that erases dies in its first store, so the erasure stays open
    Object.assign(api.resolve(PausedExecutionRepository), {
      eraseData: () => Promise.reject(new Error("the instance died")),
    });
    const pins = ingress.resolve(ExperimentRepository);
    const findPin = pins.findPin.bind(pins);
    const looked: StickyPinKey[] = [];
    const erasures: unknown[] = [];
    pins.findPin = async (key) => {
      const found = await findPin(key);
      looked.push(key);
      erasures.push(await api.eraseData(OWNER).then(({ status }) => status, String));
      return found;
    };

    // the root is of the erased scope: its tree is closed before the queue holds it
    await expect(ingress.enqueue(VariantStart, task, OWNER)).rejects.toBeInstanceOf(
      ExecutionError.Erased,
    );

    expect(erasures).toEqual(["Error: the instance died"]);
    const [key] = looked;
    if (key === undefined) throw new Error("the root was routed");
    expect(await findPin(key)).toBeUndefined();
  });
});
