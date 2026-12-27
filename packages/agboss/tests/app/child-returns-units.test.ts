/**
 * #1897: `returnedChild` and `startChildReturns` (`child-returns.ts`) — returning a lost worker's
 * child to the queue on an `Api` instance, deduplicating concurrent looks, skipping claiming keys,
 * logging store failures, and unsubscribing/draining on `stop()`.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { returnedChild, startChildReturns } from "../../src/app/remote/child-returns.js";
import type { ChildWorkerParts } from "../../src/app/remote/child-workers.js";
import { remoteChildSignals } from "../../src/flow/runtime/remote/remote-child-signals.js";
import type { QueuedChildExecution } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { treeKeyOf } from "../../src/infrastructure/in-memory-database.js";
import { asFixture } from "../helpers/as-fixture.js";

const mocks = vi.hoisted(() => ({
  reclaimedLease: vi.fn(),
  requeuedClaim: vi.fn(),
}));

vi.mock("../../src/app/remote/child-takeover.js", () => ({
  reclaimedLease: mocks.reclaimedLease,
}));
vi.mock("../../src/app/remote/look-pacing.js", () => ({
  requeuedClaim: mocks.requeuedClaim,
}));

const ROW: QueuedChildExecution = {
  tenantId: "acme",
  executionId: "child-1",
  rootExecutionId: "root-1",
  parentExecutionId: "root-1",
  rootWorkflow: "root",
  workflow: "child",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  run: "{}",
  queuedAt: new Date(0),
  claimedAt: new Date(1000),
};

const partsOf = (find: ReturnType<typeof vi.fn>, warn = vi.fn()) =>
  asFixture<ChildWorkerParts>({
    queue: { findByTenantIdAndExecutionId: find },
    log: { warn },
  });

beforeEach(() => {
  vi.resetAllMocks();
});

describe("#1897: returnedChild", () => {
  it("signals queued only when requeuedClaim returns true", async () => {
    const queued = vi.spyOn(remoteChildSignals, "queued");
    const release = vi.fn(() => Promise.resolve());
    const find = vi.fn(() => Promise.resolve(ROW));
    mocks.reclaimedLease.mockResolvedValue({ release, signal: new AbortController().signal });

    mocks.requeuedClaim.mockResolvedValueOnce(true);
    await returnedChild(partsOf(find), ROW);
    expect(queued).toHaveBeenCalledOnce();
    expect(release).toHaveBeenCalledOnce();

    queued.mockClear();
    mocks.requeuedClaim.mockResolvedValueOnce(false);
    await returnedChild(partsOf(find), ROW);
    expect(queued).not.toHaveBeenCalled();
    expect(release).toHaveBeenCalledTimes(2);
    queued.mockRestore();
  });

  it("returns without releasing or signalling when the row changed or no lease was reclaimed", async () => {
    const queued = vi.spyOn(remoteChildSignals, "queued");

    await returnedChild(
      partsOf(vi.fn(() => Promise.resolve({ ...ROW, status: ExecutionRecordStatus.Answered }))),
      ROW,
    );
    expect(mocks.reclaimedLease).not.toHaveBeenCalled();

    mocks.reclaimedLease.mockResolvedValueOnce(undefined);
    await returnedChild(partsOf(vi.fn(() => Promise.resolve(ROW))), ROW);
    expect(mocks.requeuedClaim).not.toHaveBeenCalled();
    expect(queued).not.toHaveBeenCalled();
    queued.mockRestore();
  });
});

describe("#1897: startChildReturns", () => {
  it("deduplicates in-flight looks, skips keys being claimed, logs failures, and stops cleanly", async () => {
    let finishFirst!: () => void;
    const firstDone = new Promise<void>((resolve) => {
      finishFirst = resolve;
    });
    const find = vi
      .fn()
      .mockImplementationOnce(async () => {
        await firstDone;
        return undefined;
      })
      .mockRejectedValueOnce(new Error("store boom"));
    const warn = vi.fn();
    const workers = startChildReturns(partsOf(find, warn));

    // In-flight deduplication: two signals while first is pending invoke find once
    remoteChildSignals.running(ROW, true);
    remoteChildSignals.running(ROW, true);
    expect(find).toHaveBeenCalledTimes(1);

    // Key currently being claimed is skipped
    const claimingKey = treeKeyOf(ROW.tenantId, ROW.executionId);
    const isClaiming = vi
      .spyOn(remoteChildSignals, "isClaiming")
      .mockImplementation((k) => k === claimingKey);
    finishFirst();
    await workers.stop();
    isClaiming.mockRestore();

    // After stop(), unsubscribed signal does nothing
    remoteChildSignals.running(ROW, true);
    expect(find).toHaveBeenCalledTimes(1);

    // Start a fresh watcher to verify claiming skip + error logging
    const workers2 = startChildReturns(partsOf(find, warn));
    const skipClaim = vi.spyOn(remoteChildSignals, "isClaiming").mockReturnValue(true);
    remoteChildSignals.running(ROW, true);
    expect(find).toHaveBeenCalledTimes(1);
    skipClaim.mockRestore();

    remoteChildSignals.running(ROW, true);
    await workers2.stop();
    expect(find).toHaveBeenCalledTimes(2);
    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "child-queue.failed",
      "the running child child-1 could not be put back: Error: store boom",
      { executionId: "child-1", tenantId: "acme" },
    );
  });
});
