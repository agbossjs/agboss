/**
 * #1356 (mutation shard `once-child`): the parent's wait for a remote child's row — a claim that won the race against
 * the parent's give-up is read again at once (the row, now running, is told to the reclaimers), never after a sleep.
 */
import { describe, expect, it, vi } from "vitest";
import { ChildPlacement } from "../../../src/flow/child-placement.js";
import { remoteChildSignals } from "../../../src/flow/runtime/remote/remote-child-signals.js";
import { remoteChildEndOf } from "../../../src/flow/runtime/remote/remote-child.js";
import { ExecutionRecordStatus } from "../../../src/infrastructure/execution-record.repository.js";

const mocks = vi.hoisted(() => ({ lostToClaim: vi.fn() }));
vi.mock("../../../src/flow/runtime/remote/remote-claim.js", () => ({
  lostToClaim: mocks.lostToClaim,
  assertNotResting: () => Promise.resolve(),
  savedChild: vi.fn(),
}));
vi.mock("../../../src/flow/runtime/child-thread.js", async (original) => ({
  ...(await original<typeof import("../../../src/flow/runtime/child-thread.js")>()),
  atLeafCheckpoint: vi.fn(() => Promise.resolve({})),
  asRootRun: <T>(body: () => Promise<T>) => body(),
  rootConfigOf: (config: unknown) => config,
}));

describe("#1286: the wait for a remote child's row", () => {
  it("a claim that won the race is read again at once: the running row is told before any sleep", async () => {
    const rows = [
      { status: ExecutionRecordStatus.Queued },
      { status: ExecutionRecordStatus.Running },
      { status: ExecutionRecordStatus.Running },
      { status: ExecutionRecordStatus.Answered },
    ];
    const find = vi.fn(() => Promise.resolve(rows.shift()));
    const sleep = vi.fn(() => Promise.resolve());
    mocks.lostToClaim.mockResolvedValueOnce(true).mockResolvedValue(false);
    const running = vi.spyOn(remoteChildSignals, "running");
    const graph = { checkpointer: {}, getState: () => Promise.resolve({ values: {} }) };
    const site = {
      children: {
        queue: { findByTenantIdAndExecutionId: find },
        clock: { sleep, now: () => new Date(0) },
        yieldWhile: undefined,
        claimTimeout: 5000,
      },
      lostSpend: {},
      tenantId: "acme",
      executionId: "child-1",
      placement: ChildPlacement.OtherWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };

    const end = await remoteChildEndOf(graph as never, {} as never, site as never, undefined);

    expect(end).toMatchObject({ failed: false });
    expect(running).toHaveBeenCalledExactlyOnceWith(
      { status: ExecutionRecordStatus.Running },
      true,
    );
    expect(sleep).toHaveBeenCalledOnce();
    expect(running).toHaveBeenCalledBefore(sleep);
    running.mockRestore();
  });

  it("a claim that won the race and already settled returns without opening a watch", async () => {
    const rows = [
      { status: ExecutionRecordStatus.Queued },
      { status: ExecutionRecordStatus.Answered },
    ];
    const find = vi.fn(() => Promise.resolve(rows.shift()));
    mocks.lostToClaim.mockReset().mockResolvedValueOnce(true);
    const watchEnd = vi.spyOn(remoteChildSignals, "watchEnd");
    const graph = { checkpointer: {}, getState: () => Promise.resolve({ values: {} }) };
    const site = {
      children: {
        queue: { findByTenantIdAndExecutionId: find },
        clock: { sleep: vi.fn(), now: () => new Date(0) },
        yieldWhile: undefined,
        claimTimeout: 5000,
      },
      lostSpend: {},
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "child-1",
      placement: ChildPlacement.OtherWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };

    const end = await remoteChildEndOf(graph as never, {} as never, site as never, undefined);

    expect(end).toMatchObject({ failed: false });
    expect(watchEnd).not.toHaveBeenCalled();
    watchEnd.mockRestore();
  });

  it("a deferred AfterStep stop does not fire while a running child has not parked", async () => {
    const rows = [
      { status: ExecutionRecordStatus.Running },
      { status: ExecutionRecordStatus.Running },
      { status: ExecutionRecordStatus.Running },
      { status: ExecutionRecordStatus.Answered },
    ];
    const find = vi.fn(() => Promise.resolve(rows.shift()));
    const sleep = vi.fn(() => Promise.resolve());
    mocks.lostToClaim.mockReset().mockResolvedValue(false);
    const graph = { checkpointer: {}, getState: () => Promise.resolve({ values: {} }) };
    const site = {
      children: {
        queue: { findByTenantIdAndExecutionId: find },
        clock: { sleep, now: () => new Date(0) },
        stoppedAfterStep: () => new Error("after-step-stop"),
        yieldWhile: undefined,
        claimTimeout: 5000,
      },
      lostSpend: {},
      tenantId: "acme",
      rootExecutionId: "root-1",
      executionId: "child-1",
      placement: ChildPlacement.AnyWorker,
      signal: new AbortController().signal,
      run: { thread: "t/child/child-1", initial: { child: { inheritedUsage: 0 } } },
    };

    const end = await remoteChildEndOf(graph as never, {} as never, site as never, undefined);

    expect(end).toMatchObject({ failed: false });
    expect(sleep).toHaveBeenCalledOnce();
  });
});
