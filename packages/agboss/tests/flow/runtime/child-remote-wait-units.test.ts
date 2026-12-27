/**
 * #1366 / #1614 / #1872 (shard `once-child-remote`): focused checks for kept-snapshot wait bounds,
 * `staysKept`, and lost spend carried on failed / given-up remote child ends.
 */
import { describe, expect, it, vi } from "vitest";
import { recordToolCost } from "../../../src/finops/usage.js";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import { executionScopeOf } from "../../../src/flow/runtime/carried-scope.js";
import { unrecordedSpendOf } from "../../../src/flow/runtime/carried-spend.js";
import { LOST_SPEND_KEY } from "../../../src/flow/runtime/lost-spend-store.js";
import { remoteChildEndOf } from "../../../src/flow/runtime/remote/remote-child.js";
import { BegunChildLeft } from "../../../src/flow/runtime/remote/remote-claim.js";
import { failureTextOf } from "../../../src/flow/runtime/remote/remote-failure.js";
import { settledRow } from "../../../src/flow/runtime/remote/remote-wait.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";
import { ownSnapshotKeyOf } from "../../../src/resume/child-entries.js";
import { seconds } from "../../../src/units/index.js";

const mocks = vi.hoisted(() => ({
  interrupt: vi.fn(),
  answersThread: vi.fn(),
  lostToClaim: vi.fn(),
  savedChild: vi.fn(),
  isWithdrawn: vi.fn(),
}));

vi.mock("../../../src/langchain-adapter/graph.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/langchain-adapter/graph.js")>()),
  interrupt: mocks.interrupt,
}));
vi.mock("../../../src/flow/runtime/answered-interrupts.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/flow/runtime/answered-interrupts.js")>()),
  answersThread: mocks.answersThread,
}));
vi.mock("../../../src/flow/runtime/remote/remote-claim.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/flow/runtime/remote/remote-claim.js")>()),
  lostToClaim: mocks.lostToClaim,
  assertNotResting: () => Promise.resolve(),
  savedChild: mocks.savedChild,
  isWithdrawn: mocks.isWithdrawn,
}));
vi.mock("../../../src/flow/runtime/child-thread.js", async (orig) => ({
  ...(await orig<typeof import("../../../src/flow/runtime/child-thread.js")>()),
  atLeafCheckpoint: vi.fn(() => Promise.resolve({})),
  asRootRun: <T>(body: () => Promise<T>) => body(),
  rootConfigOf: (config: unknown) => config,
}));

const graph = { checkpointer: {}, getState: () => Promise.resolve({ values: {} }) };
const KEPT_ENTRY = ownSnapshotKeyOf("root/parent/node");

describe("#1614: kept-snapshot wait bounds and staysKept", () => {
  it("waits until KEPT_FOR has elapsed since queuedAt before returning a kept row", async () => {
    const queuedAt = new Date(100_000);
    const keptRow = {
      status: ExecutionRecordStatus.Queued,
      entryKey: KEPT_ENTRY,
      queuedAt,
    };
    const justBefore = {
      children: {
        queue: {
          findByTenantIdAndExecutionId: vi
            .fn()
            .mockResolvedValueOnce(keptRow)
            .mockResolvedValueOnce(keptRow)
            .mockResolvedValueOnce({ status: ExecutionRecordStatus.Answered }),
        },
        clock: {
          now: () => new Date(queuedAt.getTime() + seconds(30) - 1),
          sleep: vi.fn(() => Promise.resolve()),
        },
        claimTimeout: 5000,
      },
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "child-1",
      placement: ChildPlacement.AnyWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };
    mocks.lostToClaim.mockResolvedValue(false);

    const waited = await settledRow(graph as never, {} as never, justBefore as never);
    expect(waited.row.status).toBe(ExecutionRecordStatus.Answered);
    expect(justBefore.children.clock.sleep).toHaveBeenCalledOnce();

    const atBound = {
      ...justBefore,
      children: {
        ...justBefore.children,
        queue: {
          findByTenantIdAndExecutionId: vi
            .fn()
            .mockResolvedValueOnce(keptRow)
            .mockResolvedValue({ status: ExecutionRecordStatus.Answered }),
        },
        clock: {
          now: () => new Date(queuedAt.getTime() + seconds(30)),
          sleep: vi.fn(() => Promise.resolve()),
        },
      },
    };
    const pauseError = new Error("reached-interrupt");
    mocks.interrupt.mockImplementationOnce(() => {
      throw pauseError;
    });
    await expect(settledRow(graph as never, {} as never, atBound as never)).rejects.toBe(
      pauseError,
    );
    expect(atBound.children.clock.sleep).not.toHaveBeenCalled();
  });

  it("keeps a queued row for the same snapshot, and withdraws one kept for another snapshot or missing build", async () => {
    const queuedAt = new Date(0);
    const keptRow = {
      status: ExecutionRecordStatus.Queued,
      entryKey: KEPT_ENTRY,
      snapshotHash: "snap-1",
      queuedAt,
    };
    const answered = { status: ExecutionRecordStatus.Answered };
    mocks.lostToClaim.mockResolvedValue(false);
    mocks.interrupt.mockReturnValue('{"int-1":"p-1"}');
    mocks.answersThread.mockResolvedValue(true);
    mocks.savedChild.mockResolvedValue(true);
    mocks.isWithdrawn.mockResolvedValue(true);

    // Same snapshot hash: staysKept returns true, never withdraws or calls confirmHeld
    const sameConfirm = vi.fn(() => Promise.resolve({ leaseExecutionId: "root-1", token: 1 }));
    const sameFind = vi.fn().mockResolvedValueOnce(keptRow).mockResolvedValue(answered);
    const sameSite = {
      children: {
        queue: { findByTenantIdAndExecutionId: sameFind },
        clock: { now: () => new Date(seconds(30)), sleep: vi.fn() },
        build: () => ({ snapshotHash: "snap-1" }),
        confirmHeld: sameConfirm,
        claimTimeout: 5000,
      },
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "child-1",
      placement: ChildPlacement.AnyWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };
    await settledRow(graph as never, {} as never, sameSite as never);
    expect(mocks.isWithdrawn).not.toHaveBeenCalled();
    expect(sameConfirm).not.toHaveBeenCalled();
    expect(mocks.answersThread).not.toHaveBeenCalled();
    expect(mocks.savedChild).not.toHaveBeenCalled();

    // Build returns undefined: withdraws without confirmHeld
    mocks.isWithdrawn.mockClear();
    const noBuildFind = vi.fn().mockResolvedValueOnce(keptRow).mockResolvedValue(answered);
    const noBuildSite = {
      ...sameSite,
      children: {
        ...sameSite.children,
        queue: { findByTenantIdAndExecutionId: noBuildFind },
        build: () => undefined,
        confirmHeld: undefined,
      },
    };
    await settledRow(graph as never, {} as never, noBuildSite as never);
    expect(mocks.isWithdrawn).toHaveBeenCalledExactlyOnceWith(noBuildSite, undefined);

    // Build property undefined: withdraws without throwing
    mocks.isWithdrawn.mockClear();
    const undefBuildFind = vi.fn().mockResolvedValueOnce(keptRow).mockResolvedValue(answered);
    const undefBuildSite = {
      ...sameSite,
      children: {
        ...sameSite.children,
        queue: { findByTenantIdAndExecutionId: undefBuildFind },
        build: undefined,
        confirmHeld: undefined,
      },
    };
    await settledRow(graph as never, {} as never, undefBuildSite as never);
    expect(mocks.isWithdrawn).toHaveBeenCalledExactlyOnceWith(undefBuildSite, undefined);
  });
});

describe("#1872: remoteChildEndOf carries lost spend and reads the exact tree", () => {
  it("reads lost spend from the child's tree and carries it on a failed row's error", async () => {
    const spent = recordToolCost("lost-tool", 7);
    const findByIdInTree = vi.fn((_tree: unknown, key: string) =>
      Promise.resolve(
        key === `${LOST_SPEND_KEY}0`
          ? JSON.stringify({ executionId: "child-1", usage: [spent] })
          : undefined,
      ),
    );
    const site = {
      children: {
        queue: {
          findByTenantIdAndExecutionId: vi.fn().mockResolvedValue({
            status: ExecutionRecordStatus.Failed,
            failure: failureTextOf(new Error("child boom")),
          }),
        },
        clock: { now: () => new Date(0), sleep: vi.fn() },
        claimTimeout: 5000,
      },
      lostSpend: { compensation: { trees: { findByIdInTree } } },
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "child-1",
      placement: ChildPlacement.AnyWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };

    const end = await remoteChildEndOf(graph as never, {} as never, site as never, undefined);

    expect(findByIdInTree).toHaveBeenCalledWith(
      { tenantId: "acme", rootExecutionId: "root-1" },
      `${LOST_SPEND_KEY}0`,
    );
    expect(end.failed).toBe(true);
    expect(unrecordedSpendOf(end.error, executionScopeOf("child-1"))).toMatchObject([
      { caller: "tool:lost-tool", costUsd: 7 },
    ]);
  });

  it("carries lost spend on a given-up (BegunChildLeft) error", async () => {
    const spent = recordToolCost("lost-given-up", 5);
    const findByIdInTree = vi.fn((_tree: unknown, key: string) =>
      Promise.resolve(
        key === `${LOST_SPEND_KEY}0`
          ? JSON.stringify({ executionId: "child-1", usage: [spent] })
          : undefined,
      ),
    );
    const failure = new Error("left behind");
    mocks.lostToClaim.mockRejectedValueOnce(new BegunChildLeft(failure));
    const site = {
      children: {
        queue: {
          findByTenantIdAndExecutionId: vi
            .fn()
            .mockResolvedValue({ status: ExecutionRecordStatus.Queued, queuedAt: new Date(0) }),
        },
        clock: { now: () => new Date(0), sleep: vi.fn() },
        claimTimeout: 5000,
      },
      lostSpend: { compensation: { trees: { findByIdInTree } } },
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "child-1",
      placement: ChildPlacement.OtherWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };

    const end = await remoteChildEndOf(graph as never, {} as never, site as never, undefined);

    expect(end.failed).toBe(true);
    expect(end.error).toBe(failure);
    expect(unrecordedSpendOf(end.error, executionScopeOf("child-1"))).toMatchObject([
      { caller: "tool:lost-given-up", costUsd: 5 },
    ]);
  });
});
