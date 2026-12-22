/**
 * #1614 AC4: a root cancelled before its first step whose undo failed ends its row failed — the cancel's own end is not the
 * row's — and a worker never reads a final error of the tree as an answer.
 */
import { beforeEach, describe, expect, vi } from "vitest";
import { endCancelled } from "../../src/app/cancel-requests.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { RootExecutionQueueRepository } from "../../src/infrastructure/root-execution-queue.repository.js";
import { testWith } from "../../src/testing/index.js";
import {
  JobSearchApplication,
  resetSeen,
  SearchStart,
  seen,
} from "./fixtures/run-input.workflow.js";
import { ROOT_WORKER_INSTANCES } from "./root-worker.cases.js";

vi.mock("../../src/app/cancel-requests.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../../src/app/cancel-requests.js")>();
  return { ...original, endCancelled: vi.fn(original.endCancelled) };
});

beforeEach(resetSeen);

const test = testWith(JobSearchApplication, { instances: ROOT_WORKER_INSTANCES });

describe("#1614 AC4: a cancel before the first step whose end failed", () => {
  test("AC4: the row ends failed, no step ran", async ({ apps }) => {
    const [ingress, worker] = apps;
    if (ingress === undefined || worker === undefined) throw new Error("two instances");
    vi.mocked(endCancelled).mockImplementationOnce(() =>
      Promise.resolve(new Error("an undo failed")),
    );
    const root = await ingress.enqueue(SearchStart, { text: "find", limit: 3 } as never);
    await ingress
      .resolve(ExecutionLeaseRepository)
      .requestCancel({ tenantId: "default", rootExecutionId: root.executionId });

    await worker.ready();

    await expect
      .poll(
        async () =>
          (
            await ingress
              .resolve(RootExecutionQueueRepository)
              .findByTenantIdAndExecutionId("default", root.executionId)
          )?.status,
        { timeout: 8000 },
      )
      .toBe("failed");
    expect(seen.actions).toHaveLength(0);
  });
});
