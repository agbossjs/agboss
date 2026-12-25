/**
 * #1665 (review B6): a worker that cannot build a variant's profile — its provider's key is not there — takes no root of it: what
 * is queued behind goes on at once, the root waits for a worker that can, and is taken as soon as this one can build it again.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { busyWorkerOf } from "./busy-worker.js";
import {
  AnswerDto,
  ParentStart,
  ran,
  resetRan,
  VariantAgent,
  VariantApplication,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";

const economy = vi.hoisted(() => ({ isGone: false, tries: 0 }));

vi.mock("../../src/application/candidate-application.js", async (original) => {
  const real = await original<typeof import("../../src/application/candidate-application.js")>();
  return {
    ...real,
    candidateApplicationOf: (...call: Parameters<typeof real.candidateApplicationOf>) => {
      economy.tries += 1;
      if (economy.isGone) return Promise.reject(new Error("no key for the provider"));
      return real.candidateApplicationOf(...call);
    },
  };
});

beforeEach(() => {
  resetRan();
  Object.assign(economy, { isGone: false, tries: 0 });
});

const test = testWith(VariantApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

const task = { text: "find", limit: 3 } as never;

const experiment = (mode: ExperimentMode): CreateExperimentInput => ({
  name: "cheaper",
  workflow: "variant-workflow",
  tenantScope: "default",
  mode,
  control: { profile: "test" },
  variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
  guardrails: {},
  criteria: {},
});

const queueOf = (app: TestApp) => app.resolve(RootExecutionQueueRepository);
const statusOf = async (app: TestApp, executionId: string) =>
  (await queueOf(app).findByTenantIdAndExecutionId("default", executionId))?.status;

async function pairOf(apps: readonly TestApp[], mode: ExperimentMode) {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("two instances");
  await ingress.ready();
  await experimentsOfApp(ingress)?.service.create(experiment(mode));
  economy.isGone = true;
  return [ingress, worker] as const;
}

describe("#1665: a worker that cannot build a variant's profile", () => {
  test("runs what is queued behind the variant's root at once, and that root once it can", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      replyWith(AnswerDto, { text: "one" }),
      replyWith(AnswerDto, { text: "two" }),
    );
    const [ingress, worker] = await pairOf(apps, ExperimentMode.ProfileSplit);
    const variant = await ingress.enqueue(VariantStart, task);
    await worker.ready();
    await expect.poll(() => economy.tries).toBe(1);
    const behind = await ingress.enqueue(ParentStart, task);

    // no time passes: nothing waits for the worker's pause after a refusal
    await expect.poll(() => statusOf(worker, behind.executionId)).toBe("answered");
    expect(await statusOf(worker, variant.executionId)).toBe("queued");
    expect(economy.tries).toBe(1);

    economy.isGone = false;
    for (let sweeps = 0; sweeps < 3; sweeps += 1) await clock.advance(SWEEP_EVERY);
    await expect.poll(() => statusOf(worker, variant.executionId)).toBe("answered");
    expect(ran.at(-1)).toEqual({ executionId: variant.executionId, profiles: "test,economy" });
    expect(economy.tries).toBe(2);
  });

  test("does not roll the variant back while another worker, busy all the time, may run it: only once none can", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "done" }));
    const [ingress, worker] = await pairOf(apps, ExperimentMode.ProfileSplit);
    const variant = await ingress.enqueue(VariantStart, task);
    await worker.ready();
    await expect.poll(() => economy.tries).toBe(1);
    const busy = await busyWorkerOf(worker, clock);
    const statusOfVariant = async () => {
      const [experiment] = await ingress.experiments.list({ limit: 1 });
      return experiment?.variants[0]?.status;
    };

    // the same root is first in the queue for five minutes, five times the grace
    for (let look = 0; look < 10; look += 1) {
      await busy.beats();
      await clock.advance(SWEEP_EVERY);
    }
    expect(await statusOfVariant()).toBe("active");
    expect(await statusOf(worker, variant.executionId)).toBe("queued");

    await busy.dies();
    for (let look = 0; look < 5; look += 1) await clock.advance(SWEEP_EVERY);
    await expect.poll(statusOfVariant).toBe("aborted-by-guardrail");
    await expect.poll(() => statusOf(worker, variant.executionId)).toBe("answered");
    expect(ran.at(-1)).toMatchObject({ profiles: "test" });
  });

  test("leaves a shadow of it queued too: it did not fail, it was not run", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(replyWith(AnswerDto, { text: "live" }));
    const [ingress, worker] = await pairOf(apps, ExperimentMode.ShadowMirror);
    const live = await ingress.enqueue(VariantStart, task);
    await worker.ready();
    await expect.poll(() => statusOf(worker, live.executionId)).toBe("answered");
    await expect.poll(() => economy.tries).toBe(1);

    await expect
      .poll(async () => (await queueOf(worker).queuedOfVariants()).map((one) => one.queued))
      .toEqual([1]);
  });
});
