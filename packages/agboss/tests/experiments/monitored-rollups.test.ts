/**
 * #1665 over #1664, in a running application: every ended run is counted for its arm, a shadow apart from the live runs, and the
 * monitor of whichever instance has its turn rolls a broken variant back by those counts, its control untouched.
 */
import { beforeEach, describe, expect } from "vitest";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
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

/** `count` roots queued in turn on both instances, in waves so each waits well within poll's default timeout, and all of them over. */
async function ranRoots(apps: readonly TestApp[], count: number): Promise<void> {
  const [first, second] = pairOf(apps);
  const queue = first.resolve(RootExecutionQueueRepository);
  const waveSize = 10;
  for (let start = 0; start < count; start += waveSize) {
    const end = Math.min(start + waveSize, count);
    const ids: string[] = [];
    for (let one = start; one < end; one += 1) {
      const { executionId } = await (one % 2 === 0 ? first : second).enqueue(VariantStart, task);
      ids.push(executionId);
    }
    await expect
      .poll(
        async () => {
          const rows = await Promise.all(
            ids.map((executionId) => queue.findByTenantIdAndExecutionId("default", executionId)),
          );
          return rows.filter((row) => row?.endedAt === undefined).length;
        },
        { interval: 10 },
      )
      .toBe(0);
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

    await ranRoots(apps, 12);

    const ended = await first.resolve(RootExecutionQueueRepository).endedOfExperiment(experimentId);
    const byQueue: Record<string, number> = {};
    for (const one of ended) byQueue[one.variantId] = (byQueue[one.variantId] ?? 0) + one.ended;
    expect(Object.keys(byQueue).sort()).toEqual(["control", "v1"]);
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

    await ranRoots(apps, 3);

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
    await ranRoots(apps, 30);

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
    await ranRoots(apps, 60);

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
