/**
 * #1665 over #1664, in a running application: every ended run is counted for its arm, a shadow apart from the live runs, and the
 * monitor of whichever instance has its turn rolls a broken variant back by those counts, its control untouched.
 */
import { beforeEach, describe, expect } from "vitest";
import { variantOfSubject } from "../../src/experiments/slot-ring.js";
import {
  CONTROL,
  ExperimentMode,
  type CreateExperimentInput,
} from "../../src/experiments/types.js";
import { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { ReflectionRollupRepository } from "../../src/infrastructure/reflection-rollup.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { minutes } from "../../src/units/index.js";
import {
  AnswerDto,
  broken,
  resetRan,
  undeclared,
  VariantAgent,
  VariantApplication,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";

beforeEach(resetRan);

const test = testWith(VariantApplication, { instances: 2 });
const task = { text: "find", limit: 3 } as never;

const experiment = (more: Partial<CreateExperimentInput> = {}): CreateExperimentInput => ({
  ...{ name: "cheaper", workflow: "variant-workflow", tenantScope: "*" },
  ...{ mode: ExperimentMode.ProfileSplit, control: { profile: "test" } },
  variants: [{ variantId: "v1", profile: "economy", weightBps: 5_000 }],
  ...more,
});

const pairOf = (apps: readonly TestApp[]): readonly [TestApp, TestApp] => {
  const [first, second] = apps;
  if (first === undefined || second === undefined) throw new Error("two instances");
  return [first, second];
};

/** `each` threads of control and `each` of `v1`, in turn: the salt is random, so threads of any name may all fall to one arm. */
async function threadsOfBoth(app: TestApp, experimentId: string, each: number): Promise<string[]> {
  const record = await app.resolve(ExperimentRepository).find(experimentId);
  if (record === undefined) throw new Error("no such experiment");
  const threadsOf = (arm: string): string[] =>
    Array.from({ length: 1_000 }, (_, at) => `person-${String(at)}`)
      .filter((thread) => variantOfSubject(record.slotMap, record.salt, thread) === arm)
      .slice(0, each);
  const ofVariant = threadsOf("v1");
  return threadsOf(CONTROL).flatMap((thread, at) => [thread, ...ofVariant.slice(at, at + 1)]);
}

/** A root of each of `threads` (`undefined`: of its own) queued on both instances, two in turn on each, each over before the next. */
async function ranRoots(
  apps: readonly TestApp[],
  threads: readonly (string | undefined)[],
): Promise<void> {
  const [first, second] = pairOf(apps);
  const queue = first.resolve(RootExecutionQueueRepository);
  for (const [one, threadId] of threads.entries()) {
    const app = one % 4 < 2 ? first : second;
    const { executionId } = await app.enqueue(VariantStart, task, { threadId });
    await expect
      .poll(
        async () => (await queue.findByTenantIdAndExecutionId("default", executionId))?.endedAt,
        { interval: 5 },
      )
      .toBeDefined();
  }
}

const armsOf = async (
  app: TestApp,
  experimentId: string,
  scope: "include-canaries" | "shadow-only",
) => {
  const buckets = await app
    .resolve(ReflectionRollupRepository)
    .queryBuckets({ experimentId, scope });
  const runs: Record<string, number> = {};
  for (const { variantId, totalRuns } of buckets)
    runs[variantId] = (runs[variantId] ?? 0) + totalRuns;
  return runs;
};

describe("#1665: the rollups of an experiment in a running application", () => {
  test("a run counts for its arm, control's too, as often as the queue saw roots end", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "done" }));
    const [first] = pairOf(apps);
    const { experimentId } = (await first.experiments.create(experiment())).experiment;

    await ranRoots(apps, await threadsOfBoth(first, experimentId, 6));

    const ended = await first.resolve(RootExecutionQueueRepository).endedOfExperiment(experimentId);
    const byQueue: Record<string, number> = {};
    for (const one of ended) byQueue[one.variantId] = (byQueue[one.variantId] ?? 0) + one.ended;
    expect(byQueue).toEqual({ control: 6, v1: 6 });
    await expect.poll(() => armsOf(first, experimentId, "include-canaries")).toEqual(byQueue);
  });

  test("a shadow counts apart from the live runs and leaves no sample", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "done" }));
    const [first] = pairOf(apps);
    const mirror = experiment({
      mode: ExperimentMode.ShadowMirror,
      variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
    });
    const { experimentId } = (await first.experiments.create(mirror)).experiment;
    broken.isOn = true;

    await ranRoots(apps, Array<undefined>(3).fill(undefined));

    await expect.poll(() => armsOf(first, experimentId, "shadow-only")).toEqual({ v1: 3 });
    expect(await armsOf(first, experimentId, "include-canaries")).toEqual({});
    const samples = await first
      .resolve(ReflectionRollupRepository)
      .listAnomalies({ tenantId: "default", experimentId, scope: "shadow-only", limit: 10 });
    expect(samples).toEqual([]);
  });

  test("shadows a dry run refuses are counted apart, shown with the reason, and roll their variant back never", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "done" }));
    const [first, second] = pairOf(apps);
    const mirror = experiment({
      mode: ExperimentMode.ShadowMirror,
      variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
      maxConcurrentShadows: 30,
    });
    const { experimentId } = (await first.experiments.create(mirror)).experiment;
    undeclared.isOn = true;

    // as many as the default guardrails need to stop a variant that fails every time
    await ranRoots(apps, Array<undefined>(30).fill(undefined));

    const refused = async () => (await second.experiments.status(experimentId)).notCompared;
    await expect
      .poll(refused)
      .toEqual([{ variantId: "v1", reason: "refused", shadows: undeclared.calls }]);
    expect(undeclared.calls).toBe(30);
    expect(await armsOf(first, experimentId, "shadow-only")).toEqual({ v1: 0 });
    await clock.advance(minutes(80));
    const { experiment: after } = await second.experiments.status(experimentId);
    expect(after.variants[0]?.status).toBe("active");
  });

  test("a broken variant is rolled back by the default guardrails once its first hour is in, and control serves everyone", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(replyWith(AnswerDto, { text: "done" }));
    const [first, second] = pairOf(apps);
    const { experimentId } = (await first.experiments.create(experiment())).experiment;
    broken.isOn = true;
    await ranRoots(apps, await threadsOfBoth(first, experimentId, 30));
    // a root's end is counted after its row says ended: the monitor's turn must find all sixty
    const counted = async () =>
      Object.values(await armsOf(first, experimentId, "include-canaries")).reduce(
        (all, runs) => all + runs,
        0,
      );
    await expect.poll(counted).toBe(60);

    await clock.advance(minutes(80));

    const variantOf = async (app: TestApp) =>
      (await app.experiments.status(experimentId)).experiment.variants[0];
    await expect.poll(async () => (await variantOf(second))?.status).toBe("aborted-by-guardrail");
    const { executionId } = await first.enqueue(VariantStart, task);
    const row = await first
      .resolve(RootExecutionQueueRepository)
      .findByTenantIdAndExecutionId("default", executionId);
    expect(row?.targetProfile).toBeUndefined();
  });
});
