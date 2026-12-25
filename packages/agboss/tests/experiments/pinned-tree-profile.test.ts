/**
 * #1665 (review M6): a tree keeps its variant's profile with itself. Its queue row may be gone, an instance that cannot run the
 * profile records a person's answer without an error and never goes on with the tree on control; with nobody to run the profile
 * the tree is held with that reason, and goes on under the profile when it can be run again.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { CandidateSets, CandidateUnavailableError } from "../../src/experiments/candidate-sets.js";
import { ExperimentMode, type CreateExperimentInput } from "../../src/experiments/types.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { SWEEP_EVERY } from "../../src/infrastructure/recovery.js";
import { callTool, replyWith, testWith, type TestApp } from "../../src/testing/index.js";
import { days } from "../../src/units/index.js";
import { busyWorkerOf } from "./busy-worker.js";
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
import { lostRow } from "../helpers/queued-row.js";

beforeEach(() => {
  resetRan();
  return () => vi.restoreAllMocks();
});

const test = testWith(VariantApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

const everyone: CreateExperimentInput = {
  name: "cheaper",
  workflow: "variant-workflow",
  tenantScope: "default",
  mode: ExperimentMode.ProfileSplit,
  control: { profile: "test" },
  variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
  guardrails: {},
  criteria: {},
};

const underEconomy = (executionId: string) => [{ executionId, profiles: "test,economy" }];

const statusOf = async (app: TestApp, executionId: string) =>
  (
    await app
      .resolve(RootExecutionQueueRepository)
      .findByTenantIdAndExecutionId("default", executionId)
  )?.status;

/** The profile cannot be built by the instances here from now on: a provider's key is gone. Each says so with its beat. */
function economyIsGone(): { readonly mockRestore: () => void } {
  const spies = [
    vi
      .spyOn(CandidateSets.prototype, "use")
      .mockRejectedValue(new CandidateUnavailableError('no key for the provider of "economy"')),
    vi.spyOn(CandidateSets.prototype, "refused", "get").mockReturnValue(["economy"]),
  ];
  return {
    mockRestore: () => {
      for (const spy of spies) spy.mockRestore();
    },
  };
}

/** A root of the variant that waits for an approval, and both instances. */
async function waiting(apps: readonly TestApp[]) {
  const [ingress, worker] = apps;
  if (ingress === undefined || worker === undefined) throw new Error("two instances");
  await ingress.ready();
  await worker.ready();
  await experimentsOfApp(ingress)?.service.create(everyone);
  const task = { text: "find", limit: 3 } as never;
  const { executionId } = await ingress.enqueue(VariantStart, task);
  await expect.poll(() => statusOf(worker, executionId), { timeout: 8000 }).toBe("paused");
  const [pause] = await worker
    .resolve(PausedExecutionRepository)
    .findAllByTenantIdAndRootExecutionId("default", executionId);
  if (pause === undefined) throw new Error("the tool waits for its approval");
  return { ingress, worker, executionId, pauseId: pause.pauseId, threadId: pause.threadId };
}

const approved = { approved: true };

describe("#1665: a tree of a profile variant", () => {
  test("goes on under its profile when its queue row is gone", async ({ apps, mockModel }) => {
    mockModel(VariantAgent).thenReturn(
      callTool(VariantApply, { text: "apply" }),
      replyWith(AnswerDto, { text: "done" }),
    );
    const { worker, executionId, pauseId } = await waiting(apps);
    const queue = worker.resolve(RootExecutionQueueRepository);
    lostRow(queue, executionId);
    expect(await queue.findByTenantIdAndExecutionId("default", executionId)).toBeUndefined();

    await worker.resume({ pauseId, decision: approved });

    expect(ran).toEqual(underEconomy(executionId));
  });

  test("answered where its profile cannot be run: recorded, held with the reason, never moved on control, and gone on with later", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      callTool(VariantApply, { text: "apply" }),
      replyWith(AnswerDto, { text: "done" }),
    );
    const { worker, executionId, pauseId } = await waiting(apps);
    const gone = economyIsGone();

    expect((await worker.resume({ pauseId, decision: approved })).pending).toEqual([]);
    for (let sweeps = 0; sweeps < 7; sweeps += 1) await clock.advance(SWEEP_EVERY);

    expect(ran).toEqual([]);
    expect(applied).toEqual([]);
    await expect
      .poll(async () => (await worker.listHeld()).items.map((one) => one.reason))
      .toEqual([HoldReason.VariantUnavailable]);

    gone.mockRestore();
    for (let sweeps = 0; sweeps < 3; sweeps += 1) await clock.advance(SWEEP_EVERY);
    await expect.poll(() => ran).toEqual(underEconomy(executionId));
    expect(applied).toEqual(["apply"]);
  });

  test("left by a worker is not held while another that may run its profile is alive, however busy: once that one is gone too", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(callTool(VariantApply, { text: "apply" }));
    const { worker, pauseId } = await waiting(apps);
    economyIsGone();
    const busy = await busyWorkerOf(worker, clock);
    await worker.resume({ pauseId, decision: approved });

    const heldAfter = async (sweeps: number, beat: () => Promise<unknown>) => {
      for (let sweep = 0; sweep < sweeps; sweep += 1) {
        await beat();
        await clock.advance(SWEEP_EVERY);
      }
      return (await worker.listHeld()).items.map((one) => one.reason);
    };
    expect(await heldAfter(12, busy.beats)).toEqual([]);

    await busy.dies();
    await heldAfter(6, () => Promise.resolve());
    await expect
      .poll(async () => (await worker.listHeld()).items.map((one) => one.reason))
      .toEqual([HoldReason.VariantUnavailable]);
  });

  test("whose freeze is lifted where its profile cannot be run waits for an instance that can", async ({
    apps,
    clock,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturn(
      callTool(VariantApply, { text: "apply" }),
      replyWith(AnswerDto, { text: "done" }),
    );
    const { ingress, worker, executionId, pauseId, threadId } = await waiting(apps);
    await ingress.enqueueResume({ pauseId, decision: approved });
    await worker.pause(threadId, { anyOwner: true, actor: { id: "op" } });
    const gone = economyIsGone();

    await worker.unpause(threadId, { anyOwner: true, actor: { id: "op" } });
    await clock.advance(SWEEP_EVERY);
    expect(ran).toEqual([]);

    gone.mockRestore();
    for (let sweeps = 0; sweeps < 3; sweeps += 1) await clock.advance(SWEEP_EVERY);
    await expect.poll(() => ran).toEqual(underEconomy(executionId));
  });
});
