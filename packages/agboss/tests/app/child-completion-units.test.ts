/**
 * #1850 — a queued child's worker says that the child ended only while the child's lease is its own: an ended row would hide
 * from the next holder that a worker was lost with an action under way. Found by the search (seed 6882): a worker whose
 * lease had run out, unseen by itself, ended the row, and a payment that had gone through was never told.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { completedChild } from "../../src/app/remote/child-completion.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({ runQueuedChild: vi.fn() }));
vi.mock("../../src/app/remote/queued-child-run.js", () => mocks);

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const ROW = { ...TREE, executionId: "child-1", rootWorkflow: "root" } as QueuedChildExecution;
const FAILED = { end: { status: ExecutionRecordStatus.Failed, failure: "stopped" } };

function worker(assertHeld: () => void) {
  const registry = new CompensationRegistry();
  const complete = vi.fn(() => Promise.resolve(true));
  const parts = {
    queue: { completeByTenantIdAndExecutionId: complete },
    registry: { rootOf: () => ({ deps: { compensation: { registry } } }) },
    interruption: new AbortController().signal,
  };
  const lease = asFixture<HeldExecutionLease>({
    scopeKey: "child-lease",
    signal: new AbortController().signal,
    assertHeld,
  });
  const run = () => completedChild(parts as never, ROW, lease, new AbortController().signal);
  return { complete, registry, run };
}

beforeEach(() => {
  mocks.runQueuedChild.mockReset().mockResolvedValue(FAILED);
});

describe("#1850: the end of a queued child, by its worker", () => {
  it("whose lease is still its own: the row is completed", async () => {
    const { complete, run } = worker(() => undefined);
    expect(await run()).toEqual({ pass: FAILED, done: true });
    expect(complete).toHaveBeenCalledExactlyOnceWith("acme", "child-1", FAILED.end);
  });

  it("whose lease ran out while it finished: the row stays for the next holder", async () => {
    const { complete, run } = worker(() => {
      throw new Error("the lease ran out");
    });
    expect(await run()).toBeUndefined();
    expect(complete).not.toHaveBeenCalled();
  });

  it("keeps what the child wrote to undo until the run is over, though its tree's pass ended here", async () => {
    const { registry, run } = worker(() => undefined);
    const keys = () => registry.entriesOf(TREE, () => true).map((entry) => entry.key);
    let during: readonly string[] = [];
    mocks.runQueuedChild.mockImplementation(() => {
      registry.write(TREE, [{ key: "paid", status: "open" } as never], "child-lease");
      registry.forget(TREE);
      during = keys();
      return Promise.resolve(FAILED);
    });
    await run();
    expect(during).toEqual(["paid"]);
    expect(keys()).toEqual([]);
  });
});
