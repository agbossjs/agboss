/**
 * #1665, #1620: a dry run belongs to the one instance it runs on, its children too. A child of `AnyWorker` placement used to be queued
 * in the run's own queue, which no worker reads: `app.simulate` and a shadow of such a workflow waited for it for ever.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { ExecutionRole } from "../../src/app/execution-role.js";
import { experimentsOfApp } from "../../src/application/remembered-experiments.js";
import { ExperimentMode } from "../../src/experiments/types.js";
import { InMemoryChildExecutionQueueRepository } from "../../src/infrastructure/in-memory-child-execution-queue.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { replyWith, testWith } from "../../src/testing/index.js";
import {
  AnswerDto,
  ParentStart,
  ran,
  resetRan,
  VariantAgent,
  VariantApplication,
} from "./fixtures/variant-app/variant.application.js";

beforeEach(resetRan);

const task = { text: "find", limit: 3 } as never;
const answered = replyWith(AnswerDto, { text: "one" });

const alone = testWith(VariantApplication);
const test = testWith(VariantApplication, {
  instances: [{ role: ExecutionRole.Ingress }, { role: ExecutionRole.Worker }],
});

describe("#1665: the children of a dry run stay in its process", () => {
  alone(
    "app.simulate of a workflow with an AnyWorker child ends, and queues none",
    async ({ app, mockModel }) => {
      mockModel(VariantAgent).thenReturnAlways(answered);
      const queued = vi.spyOn(InMemoryChildExecutionQueueRepository.prototype, "saveIfAbsent");

      const result = await app.simulate(ParentStart, task);

      expect(result.status).toBe("finished");
      expect(queued).not.toHaveBeenCalled();
    },
  );

  test("a shadow's child runs inside the shadow, under the variant's profile; only the live root's child is queued", async ({
    apps,
    mockModel,
  }) => {
    mockModel(VariantAgent).thenReturnAlways(answered);
    const queued = vi.spyOn(InMemoryChildExecutionQueueRepository.prototype, "saveIfAbsent");
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    await ingress.ready();
    await experimentsOfApp(ingress)?.service.create({
      name: "mirrored",
      workflow: "variant-parent-workflow",
      tenantScope: "default",
      mode: ExperimentMode.ShadowMirror,
      control: { profile: "test" },
      variants: [{ variantId: "v1", profile: "economy", weightBps: 10_000 }],
      guardrails: {},
      criteria: {},
    });
    const live = await ingress.enqueue(ParentStart, task);
    const roots = ingress.resolve(RootExecutionQueueRepository);
    const isMirrored = async (): Promise<boolean> =>
      (await roots.queuedOfVariants()).some((one) => one.isShadowDryRun);
    await expect.poll(isMirrored).toBe(true);

    await worker.ready();

    await expect.poll(() => ran.length, { timeout: 8000 }).toBe(2);
    expect(ran.map(({ profiles }) => profiles).sort()).toEqual(["test", "test,economy"]);
    expect(queued.mock.calls.map(([row]) => row.rootExecutionId)).toEqual([live.executionId]);
    const endedRow = () => roots.findByTenantIdAndExecutionId("default", live.executionId);
    await expect.poll(async () => (await endedRow())?.status, { timeout: 8000 }).toBe("answered");
  });
});
