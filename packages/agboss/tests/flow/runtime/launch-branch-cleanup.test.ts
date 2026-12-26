/**
 * #1341 (ledger-branch shard) — `branchCleanupsRan`: guards on missing frame/stepEntries, forwards tree,
 * timeout, clock, cleanupBound, lease signal, and matches entries strictly on executionId, nodeId, visitNumber,
 * and itemIndex.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import { Clock } from "../../../src/infrastructure/clock.js";
import { branchCleanupsRan } from "../../../src/flow/runtime/launch/branch-cleanup.js";
import { cleanupsRan } from "../../../src/flow/runtime/interrupt-wait.js";

vi.mock("../../../src/flow/runtime/interrupt-wait.js", () => ({
  cleanupsRan: vi.fn(() => Promise.resolve()),
}));

beforeEach(() => {
  vi.clearAllMocks();
});

const frameOf = (over: Record<string, unknown> = {}) => ({
  execution: {
    executionId: "exec-1",
    tenant: { tenantId: "tenant-1" },
    root: { executionId: "root-1" },
    lease: { signal: new AbortController().signal },
    ...((over.execution as object | undefined) ?? {}),
  },
  step: {
    nodeId: "node-a",
    visitNumber: 2,
    itemIndex: 3,
    ...((over.step as object | undefined) ?? {}),
  },
});

describe("branchCleanupsRan", () => {
  it("does nothing when frame or stepEntries is absent", async () => {
    await branchCleanupsRan({
      visited: undefined,
      deps: { stepEntries: {} },
      config: undefined,
      state: { runId: "r" },
    } as never);
    await branchCleanupsRan({
      visited: () => ({ frame: frameOf() }),
      deps: { stepEntries: undefined },
      config: undefined,
      state: { runId: "r" },
    } as never);

    expect(cleanupsRan).not.toHaveBeenCalled();
  });

  it("forwards tree, timeout, clock, cleanupBound, lost signal, and matches all four step fields", async () => {
    const frame = frameOf();
    const clock = Object.assign(Object.create(Clock.prototype) as Clock, {
      now: () => new Date(),
    });
    const stepEntries = { id: "entries" };
    const bound = { isClosing: false };
    await branchCleanupsRan({
      visited: () => ({ frame }),
      deps: { stepEntries, compensation: { interruptTimeout: 777 } },
      config: {
        configurable: {
          clock,
          agbossPassWait: {
            isClosing: false,
            settle: () => Promise.resolve(),
            cleanupBound: bound,
          },
        },
      },
      state: { runId: "r" },
    } as never);

    expect(cleanupsRan).toHaveBeenCalledOnce();
    const args = vi.mocked(cleanupsRan).mock.calls[0]?.[0];
    expect(args).toMatchObject({
      tree: { tenantId: "tenant-1", rootExecutionId: "exec-1" },
      stepEntries,
      timeout: 777,
      clock,
      bound,
      lost: frame.execution.lease.signal,
    });
    const matches = args?.matches;
    expect(
      matches?.({ executionId: "exec-1", nodeId: "node-a", visitNumber: 2, itemIndex: 3 } as never),
    ).toBe(true);
    expect(
      matches?.({ executionId: "exec-2", nodeId: "node-a", visitNumber: 2, itemIndex: 3 } as never),
    ).toBe(false);
    expect(
      matches?.({ executionId: "exec-1", nodeId: "node-b", visitNumber: 2, itemIndex: 3 } as never),
    ).toBe(false);
    expect(
      matches?.({ executionId: "exec-1", nodeId: "node-a", visitNumber: 9, itemIndex: 3 } as never),
    ).toBe(false);
    expect(
      matches?.({ executionId: "exec-1", nodeId: "node-a", visitNumber: 2, itemIndex: 4 } as never),
    ).toBe(false);
  });
});
