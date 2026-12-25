/**
 * #1665 (Q2, AC1): a profile split — a variant's roots run on the workflow set of its profile, built with the first of them,
 * control's never leave the instance's own; an unknown profile activates nothing, an aborted variant's queued roots run on
 * control, and a set goes once no open experiment uses it.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentInvalidError } from "../../src/experiments/errors.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExperimentRepository } from "../../src/infrastructure/experiment.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { callTool, replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { minutes } from "../../src/units/index.js";
import {
  AnswerDto,
  applied,
  ParentStart,
  ran,
  resetRan,
  VariantAgent,
  VariantApplication,
  VariantApply,
  VariantStart,
} from "./fixtures/variant-app/variant.application.js";
import { rewrittenRow } from "../helpers/queued-row.js";

beforeEach(resetRan);

const test = testWith(VariantApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

const task = { text: "find", limit: 3 } as never;

/** Everyone on the variant `economy`: whatever the thread, its slot is the variant's. */
const split = (weightBps = 10_000): CreateExperimentInput => ({
  name: "cheaper",
  workflow: "variant-workflow",
  tenantScope: "default",
  mode: ExperimentMode.ProfileSplit,
  control: { profile: "test" },
  variants: [{ variantId: "v1", profile: "economy", weightBps }],
  guardrails: {},
  criteria: {},
});

function experimentsOf(app: TestApp) {
  const experiments = experimentsOfApp(app);
  if (experiments === undefined) throw new Error("the app is built");
  return experiments;
}

function pairOf(apps: readonly TestApp[]): readonly [TestApp, TestApp] {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("two instances");
  return [ingress, worker];
}

const statusOf = async (app: TestApp, executionId: string) =>
  (
    await app
      .resolve(RootExecutionQueueRepository)
      .findByTenantIdAndExecutionId("default", executionId)
  )?.status;

const ended = (app: TestApp, executionId: string, status = "answered") =>
  expect.poll(() => statusOf(app, executionId), { timeout: 8000 }).toBe(status);

/** The pause the root's write tool waits in. */
async function pauseOf(app: TestApp, rootExecutionId: string): Promise<string> {
  const [pause] = await app
    .resolve(PausedExecutionRepository)
    .findAllByTenantIdAndRootExecutionId("default", rootExecutionId);
  if (pause === undefined) throw new Error("the tool waits for its approval");
  return pause.pauseId;
}

describe("#1665: a profile split", () => {
  test("AC1: the variant's roots run under its profile, control's under the instance's own", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      replyWith(AnswerDto, { text: "one" }),
      replyWith(AnswerDto, { text: "two" }),
    );
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    await worker.ready();
    const { service } = experimentsOf(ingress);
    const before = await ingress.enqueue(VariantStart, task);
    await ended(worker, before.executionId);

    const { experimentId } = await service.create(split());
    const after = await ingress.enqueue(VariantStart, task);
    await ended(worker, after.executionId);

    expect(ran).toEqual([
      { executionId: before.executionId, profiles: "test" },
      { executionId: after.executionId, profiles: "test,economy" },
    ]);
    const row = await worker
      .resolve(RootExecutionQueueRepository)
      .findByTenantIdAndExecutionId("default", after.executionId);
    expect(row).toMatchObject({ experimentId, variantId: "v1", targetProfile: "economy" });
  });

  test("AC1: an answered pause of a variant's root goes on under its profile, whoever answers it", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      callTool(VariantApply, { text: "apply" }),
      replyWith(AnswerDto, { text: "done" }),
    );
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    await worker.ready();
    await experimentsOf(ingress).service.create(split());
    const root = await ingress.enqueue(VariantStart, task);
    await ended(worker, root.executionId, "paused");
    const pauseId = await pauseOf(worker, root.executionId);

    await worker.resume({ pauseId, decision: { approved: true } });

    expect(ran).toEqual([{ executionId: root.executionId, profiles: "test,economy" }]);
  });

  test("AC1: an answer recorded by an ingress is taken to the finish under the profile by a worker's sweep", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      callTool(VariantApply, { text: "apply" }),
      replyWith(AnswerDto, { text: "done" }),
    );
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    await worker.ready();
    await experimentsOf(ingress).service.create(split());
    const root = await ingress.enqueue(VariantStart, task);
    await ended(worker, root.executionId, "paused");
    const pauseId = await pauseOf(worker, root.executionId);

    await ingress.enqueueResume({ pauseId, decision: { approved: true } });
    await clock.advance(minutes(1));

    await expect
      .poll(() => ran)
      .toEqual([{ executionId: root.executionId, profiles: "test,economy" }]);
    expect(applied).toEqual(["apply"]);
  });

  test("AC1: a child of a variant's tree claimed from the queue runs under the tree's profile", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(replyWith(AnswerDto, { text: "one" }));
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    await worker.ready();
    await experimentsOf(ingress).service.create({
      ...split(),
      workflow: "variant-parent-workflow",
    });
    const queued = vi.spyOn(worker.resolve(ChildExecutionQueueRepository), "saveIfAbsent");
    const root = await ingress.enqueue(ParentStart, task);
    await ended(worker, root.executionId);

    expect(ran).toEqual([{ executionId: expect.any(String), profiles: "test,economy" }]);
    expect(ran[0]?.executionId).not.toBe(root.executionId);
    // known by its pin to the workers that can build the profile alone
    expect(queued.mock.calls[0]?.[0].entryKey).toMatch(/@profile:economy$/);
  });

  test("Q2: a stop waits for a root running on a profile's set and closes the set", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(replyWith(AnswerDto, { text: "one" }));
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    await worker.ready();
    await experimentsOf(ingress).service.create(split());
    const root = await ingress.enqueue(VariantStart, task);
    const { candidates } = experimentsOf(worker);
    await expect.poll(() => candidates.profiles, { timeout: 8000 }).toEqual(["economy"]);

    await worker.close();

    expect(candidates.profiles).toEqual([]);
    expect(["answered", "queued", "running"]).toContain(await statusOf(ingress, root.executionId));
  });

  test("Q2: an experiment whose profile does not exist, or moves the stores, is not activated", async ({
    app,
  }) => {
    await app.ready();
    const { service } = experimentsOf(app);
    const [variant] = split().variants;
    if (variant === undefined) throw new Error("one variant");
    const unknown = service.create({ ...split(), variants: [{ ...variant, profile: "ghost" }] });

    await expect(unknown).rejects.toBeInstanceOf(ExperimentInvalidError);
    await expect(unknown).rejects.toThrow(
      /\[experiment\.invalid\] the profile "ghost" cannot be run: no profile "ghost"/,
    );
    const store = app.resolve(ExperimentRepository);
    expect(await store.list({ limit: 10 })).toEqual([]);

    const { experimentId } = await service.create(split());
    const added = { variantId: "v2", profile: "ghost", weightBps: 0 };
    await expect(service.reweight(experimentId, { addVariants: [added] })).rejects.toBeInstanceOf(
      ExperimentInvalidError,
    );
    expect((await store.find(experimentId))?.version).toBe(1);
  });

  test("AC1: the queued roots of an aborted variant run on control", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(replyWith(AnswerDto, { text: "one" }));
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    const { service } = experimentsOf(ingress);
    const { experimentId } = await service.create(split());
    const root = await ingress.enqueue(VariantStart, task);

    await service.abortVariant(experimentId, "v1", "operator");
    await worker.ready();
    await ended(worker, root.executionId);

    expect(ran).toEqual([{ executionId: root.executionId, profiles: "test" }]);
  });

  test("AC1: a root queued under a variant while it was aborted is released by the worker that claims it", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(replyWith(AnswerDto, { text: "one" }));
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    const { service } = experimentsOf(ingress);
    const { experimentId } = await service.create(split());
    await service.abortVariant(experimentId, "v1", "operator");
    const store = ingress.resolve(ExperimentRepository);
    const record = await store.find(experimentId);
    if (record === undefined) throw new Error("the experiment is kept");
    const queue = ingress.resolve(RootExecutionQueueRepository);
    const root = await ingress.enqueue(VariantStart, task);
    // the row as an ingress that routed it just before the abort wrote it
    rewrittenRow(queue, root.executionId, {
      ...{ experimentId, variantId: "v1", targetProfile: "economy" },
    });

    await worker.ready();
    await ended(worker, root.executionId);

    expect(ran).toEqual([{ executionId: root.executionId, profiles: "test" }]);
  });

  test("Q2: the set of a profile goes once no open experiment uses it, and the instance runs on", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      replyWith(AnswerDto, { text: "one" }),
      replyWith(AnswerDto, { text: "two" }),
    );
    const [ingress, worker] = pairOf(apps);
    await ingress.ready();
    await worker.ready();
    const { service } = experimentsOf(ingress);
    const { candidates } = experimentsOf(worker);
    const { experimentId } = await service.create(split());
    expect(candidates.profiles).toEqual([]);
    const first = await ingress.enqueue(VariantStart, task);
    await ended(worker, first.executionId);
    expect(candidates.profiles).toEqual(["economy"]);
    await clock.advance(minutes(1));
    expect(candidates.profiles).toEqual(["economy"]);

    await service.abort(experimentId);
    for (let waited = 0; waited < 3; waited += 1) await clock.advance(minutes(1));
    await expect.poll(() => candidates.profiles).toEqual([]);

    const second = await ingress.enqueue(VariantStart, task);
    await ended(worker, second.executionId);
    expect(ran.map((one) => one.profiles)).toEqual(["test,economy", "test"]);
  });
});
