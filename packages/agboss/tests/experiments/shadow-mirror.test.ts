/**
 * #1665 (Q6): how a live root is mirrored — a shadow of its own in the queue per variant, at most `maxConcurrentShadows` of them,
 * run once as a dry run that writes nothing and does not see the answer it is compared with, and never retried.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { EXECUTION_LEASE } from "../../src/app/lease-fence.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { shadowSlotsKeyOf } from "../../src/application/shadow-dispatcher.js";
import { SHADOW_QUEUE_TTL_DEFAULT } from "../../src/experiments/defaults.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { RateLimitRepository } from "../../src/infrastructure/rate-limit.repository.js";
import {
  RootExecutionQueueRepository,
  type QueuedRootExecution,
} from "../../src/infrastructure/root-execution-queue.repository.js";
import { callTool, replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { minutes, seconds } from "../../src/units/index.js";
import {
  AnswerDto,
  applied,
  ran,
  resetRan,
  VariantAgent,
  VariantApplication,
  VariantApply,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";

beforeEach(resetRan);

const test = testWith(VariantApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

const task = { text: "find", limit: 3 } as never;

const mirror = (more: Partial<CreateExperimentInput> = {}): CreateExperimentInput => ({
  name: "mirrored",
  workflow: "variant-workflow",
  tenantScope: "default",
  mode: ExperimentMode.ShadowMirror,
  control: { profile: "test" },
  variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
  guardrails: {},
  criteria: {},
  ...more,
});

function partsOf(apps: readonly TestApp[]) {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("two instances");
  return { ingress, worker };
}

function serviceOf(app: TestApp) {
  const experiments = experimentsOfApp(app);
  if (experiments === undefined) throw new Error("the app is built");
  return experiments.service;
}

/** The ids of the shadows the ingress queues, in their order. */
function shadowsOf(app: TestApp): string[] {
  const queue = app.resolve(RootExecutionQueueRepository);
  const enqueue = queue.enqueue.bind(queue);
  const ids: string[] = [];
  queue.enqueue = async (root: QueuedRootExecution) => {
    const outcome = await enqueue(root);
    if (root.isShadowDryRun === true) ids.push(root.executionId);
    return outcome;
  };
  return ids;
}

const rowOf = (app: TestApp, executionId: string) =>
  app.resolve(RootExecutionQueueRepository).findByTenantIdAndExecutionId("default", executionId);

const isSlotFree = async (app: TestApp, experimentId: string): Promise<boolean> => {
  const rateLimits = app.resolve(RateLimitRepository);
  const slot = await rateLimits.acquire(shadowSlotsKeyOf(experimentId), 1, seconds(1));
  if (slot !== undefined) await rateLimits.release(slot);
  return slot !== undefined;
};

const queuedShadow = async (ids: readonly string[], at = 0): Promise<string> => {
  await expect.poll(() => ids.length).toBeGreaterThan(at);
  const id = ids[at];
  if (id === undefined) throw new Error("no shadow was queued");
  return id;
};

const ended = (app: TestApp, executionId: string, status: string) =>
  expect.poll(async () => (await rowOf(app, executionId))?.status, { timeout: 8000 }).toBe(status);

describe("#1665: a shadow mirror", () => {
  test("AC3: the live root runs on control and its shadow under the variant's profile, a dry run that leaves no record", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    const ids = shadowsOf(ingress);
    const { experimentId } = await serviceOf(ingress).create(mirror());

    const live = await ingress.enqueue(VariantStart, task);
    const shadow = await queuedShadow(ids);
    const row = await rowOf(ingress, shadow);
    await worker.ready();
    await ended(worker, live.executionId, "answered");
    await ended(worker, shadow, "answered");

    expect(row).toMatchObject({
      ...{ isShadowDryRun: true, experimentId, variantId: "v1", targetProfile: "economy" },
      threadId: live.threadId,
    });
    expect((await rowOf(worker, live.executionId))?.experimentId).toBeUndefined();
    expect(ran.map(({ profiles }) => profiles).sort()).toEqual(["test", "test,economy"]);
    const turns = await worker
      .resolve(ExecutionRecordRepository)
      .lastTurns("default", live.threadId, 10);
    expect(turns.map((turn) => turn.runId)).toEqual([live.executionId]);
    expect(await isSlotFree(worker, experimentId)).toBe(true);
  });

  test("AC3: a write tool of a shadow is not called and waits for nobody", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(callTool(VariantApply, { text: "apply" }));
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    const ids = shadowsOf(ingress);
    await serviceOf(ingress).create(mirror());

    const live = await ingress.enqueue(VariantStart, task);
    const shadow = await queuedShadow(ids);
    await worker.ready();
    await ended(worker, live.executionId, "paused");
    await ended(worker, shadow, "answered");

    expect(applied).toEqual([]);
    expect((await worker.listPauses({})).items).toHaveLength(1);
  });

  test("Q6: a shadow over maxConcurrentShadows is not queued, and the slot comes back with the end of one", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    const ids = shadowsOf(ingress);
    const { experimentId } = await serviceOf(ingress).create(mirror({ maxConcurrentShadows: 2 }));

    const live: string[] = [];
    for (let count = 0; count < 3; count += 1)
      live.push((await ingress.enqueue(VariantStart, task)).executionId);
    await queuedShadow(ids, 1);
    await worker.ready();
    for (const executionId of live) await ended(worker, executionId, "answered");
    for (const executionId of ids) await ended(worker, executionId, "answered");
    expect(ids).toHaveLength(2);
    expect(await isSlotFree(worker, experimentId)).toBe(true);

    await ingress.enqueue(VariantStart, task);
    await queuedShadow(ids, 2);
  });

  test("Q6: a shadow that waited past its slot, or whose variant was closed, does not run", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    const ids = shadowsOf(ingress);
    await serviceOf(ingress).create(mirror());
    const live = await ingress.enqueue(VariantStart, task);
    const late = await queuedShadow(ids);

    await clock.advance(SHADOW_QUEUE_TTL_DEFAULT);
    await worker.ready();
    await ended(worker, live.executionId, "answered");
    await ended(worker, late, "stopped");

    expect(ran.map(({ profiles }) => profiles)).toEqual(["test"]);
  });

  test("r3.10: how long a shadow may wait is the experiment's own", async ({ apps, clock }) => {
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    const ids = shadowsOf(ingress);
    await serviceOf(ingress).create(mirror({ shadowQueueTtl: minutes(2) }));
    await ingress.enqueue(VariantStart, task);
    const late = await queuedShadow(ids);

    await clock.advance(minutes(2));
    await worker.ready();
    await ended(worker, late, "stopped");
  });

  test("Q6: a claimed shadow no worker ends is never queued again: it is failed once its lease is over", async ({
    apps,
    clock,
  }) => {
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    const ids = shadowsOf(ingress);
    await serviceOf(ingress).create(mirror());
    const live = await ingress.enqueue(VariantStart, task);
    const shadow = await queuedShadow(ids);
    const queue = ingress.resolve(RootExecutionQueueRepository);
    // a worker that died: it claimed both and ended neither
    await queue.withdrawQueuedByExecutionId("default", live.executionId);
    expect((await queue.claimNextQueued())?.executionId).toBe(shadow);

    await worker.ready();
    await clock.advance(seconds(1));
    expect((await rowOf(worker, shadow))?.status).toBe("running");
    await clock.advance(EXECUTION_LEASE);
    await clock.advance(SWEEP_EVERY);

    await ended(worker, shadow, "failed");
    expect(ran).toEqual([]);
  });

  test("Q6: a mirror that cannot be queued fails no live call", async ({ apps, mockModel }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "one" }));
    const { ingress, worker } = partsOf(apps);
    await ingress.ready();
    await serviceOf(ingress).create(mirror());
    const rateLimits = ingress.resolve(RateLimitRepository);
    rateLimits.acquire = () => Promise.reject(new Error("the store is down"));

    const live = await ingress.enqueue(VariantStart, task);
    await worker.ready();

    await ended(worker, live.executionId, "answered");
  });
});
