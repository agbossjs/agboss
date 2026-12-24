/**
 * #1614: a root names the snapshot of the build that queued it, and another build reads that snapshot to start it. An ingress has
 * no liveness row, so a sweep may have removed its snapshot: `app.enqueue` stores it again once the root's row is there, before
 * the call is answered. In-memory stores and SQLite.
 */
import { afterAll, beforeAll, beforeEach, describe, expect, vi } from "vitest";
import { ApplicationContext } from "../../src/flow/context/application-context.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record-status.js";
import { ExecutionRecordRepository } from "../../src/infrastructure/execution-record.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith, type WorkflowFixtures } from "../../src/testing/index.js";
import { ERASURE_INSTANCES } from "./enqueue-erasure.cases.js";
import {
  SEALED_ROOT_IDEMPOTENCY_VARIABLE,
  SEALED_ROOT_PII_VARIABLE,
  sealedJobSearchApplication,
} from "./fixtures/root-worker.fixture.js";
import { resetSeen, SearchStart } from "./fixtures/run-input.workflow.js";

beforeAll(() => {
  vi.stubEnv(SEALED_ROOT_PII_VARIABLE, "root-snapshot-seal-key");
  vi.stubEnv(SEALED_ROOT_IDEMPOTENCY_VARIABLE, "root-snapshot-idempotency-key");
});
afterAll(() => {
  vi.unstubAllEnvs();
});
beforeEach(resetSeen);

const INPUT = { text: "find", limit: 3 };

/** The ingress, started, and a sweep that finds no instance alive. */
async function ingressOf({ apps, clock }: Pick<WorkflowFixtures, "apps" | "clock">) {
  const [ingress] = apps;
  if (ingress === undefined) throw new Error("an ingress instance");
  await ingress.ready();
  const { builds } = ingress.resolve(ExecutionRecordRepository);
  const { name } = ingress.resolve(ApplicationContext);
  return {
    ingress,
    builds,
    queue: ingress.resolve(RootExecutionQueueRepository),
    sweep: () => builds.sweepSnapshots(name, clock.now().getTime() + 1),
    stored: async () => (await builds.listSnapshots(name)).map((one) => one.snapshotHash),
  };
}

for (const storage of ["memory", "sqlite"] as const)
  describe(`the snapshot an enqueued root names (${storage})`, () => {
    const test = () =>
      testWith(sealedJobSearchApplication(storage), {
        storage: "listed",
        instances: ERASURE_INSTANCES,
      });

    test()(
      "is stored again by the call that queues the root, and kept from then on",
      async ({ apps, clock }) => {
        const { ingress, queue, sweep, stored } = await ingressOf({ apps, clock });
        expect(await sweep()).toBe(1);

        const root = await ingress.enqueue(SearchStart, INPUT as never);

        const row = await queue.findByTenantIdAndExecutionId("default", root.executionId);
        expect(await stored()).toEqual([row?.snapshotHash]);
        expect(await sweep()).toBe(0);
      },
    );

    test()(
      "is stored again by a replay while the root waits, not once it has ended",
      async ({ apps, clock }) => {
        const { ingress, builds, queue, sweep, stored } = await ingressOf({ apps, clock });
        const options = { idempotencyKey: "order:snapshot" };
        await sweep();
        vi.spyOn(builds, "ensureSnapshot").mockRejectedValueOnce(new Error("the store blinked"));
        // the first call could not make sure of it: the root is accepted all the same
        const root = await ingress.enqueue(SearchStart, INPUT as never, options);
        expect(await stored()).toEqual([]);

        await ingress.enqueue(SearchStart, INPUT as never, options);
        expect(await stored()).toHaveLength(1);

        await queue.claimNextQueued();
        await queue.completeByTenantIdAndExecutionId(
          "default",
          root.executionId,
          ExecutionRecordStatus.Answered,
        );
        expect(await sweep()).toBe(1);
        expect(await ingress.enqueue(SearchStart, INPUT as never, options)).toMatchObject({
          deduplicated: true,
        });
        expect(await stored()).toEqual([]);
      },
    );
  });
