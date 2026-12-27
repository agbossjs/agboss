/**
 * #1366 (shard once-child) — a queued child's end announced once by its worker (#562): `onExecutionEnd` only
 * when the worker's completion of the child's row won, `onExecutionError` only for a cancelled child whose row
 * went with its tree, neither otherwise, and the event's identity and spend as the parent's step made them
 * before #562. Each rule on its own, with an observer that lists what it heard.
 */
import { describe, expect, it, vi } from "vitest";
import {
  announcePass,
  cancelledOf,
  type AnnouncedPass,
  type ClaimedChild,
} from "../../src/app/remote/child-end-event.js";
import type { GraphDeps } from "../../src/graph/deps.js";
import type { RemoteChildRun } from "../../src/flow/runtime/remote/remote-child-run.js";
import { ExecutionObserverManager } from "../../src/core/observer-manager.js";
import { ExecutionCancelledError } from "../../src/core/errors.js";
import { recordToolCost } from "../../src/finops/usage.js";
import type { ChildExecutionQueueRepository } from "../../src/infrastructure/child-execution-queue.repository.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { asFixture } from "../helpers/as-fixture.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import {
  markUnwinding,
  UNWINDING_KEY,
  unwindingMarkOf,
} from "../../src/flow/runtime/compensation/unwinding-marks.js";

vi.mock("../../src/flow/runtime/workflow-keys.js", () => ({
  workflowIdentityOf: () => ({ name: "child-workflow", version: "v2", configHash: "hash-1" }),
  nodeRecordIn: (_deps: unknown, name: string) => ({ name, kind: "workflow-finish" }),
}));

const row = {
  tenantId: "acme",
  executionId: "child-1",
  parentExecutionId: "parent-1",
  rootExecutionId: "root-1",
  rootWorkflow: "root-workflow",
  workflow: "child-workflow",
  depth: 2,
  status: ExecutionRecordStatus.Running,
  run: "{}",
  queuedAt: new Date("2026-11-20T10:00:00.000Z"),
};

const [inherited, one, two] = [
  recordToolCost("parent", 1),
  recordToolCost("child-a", 2),
  recordToolCost("child-b", 4),
];

function claimedOf() {
  const observer = {
    onExecutionEnd: vi.fn((_event: { spend: { totalUsd: number; calls: number } }) =>
      Promise.resolve(),
    ),
    onExecutionError: vi.fn(() => Promise.resolve()),
  };
  const claimed: ClaimedChild = {
    deps: { observer: new ExecutionObserverManager([observer]) } as GraphDeps<string>,
    row,
    run: { threadId: "thread-1", initial: { child: { inheritedUsage: 1 } } } as RemoteChildRun,
  };
  return { observer, claimed };
}

const IDENTITY = {
  executionId: "child-1",
  parentExecutionId: "parent-1",
  rootExecutionId: "root-1",
  threadId: "thread-1",
  tenantId: "acme",
  workflow: { name: "child-workflow", version: "v2", startedVersion: "v2", configHash: "hash-1" },
};

const queueOf = (found: () => Promise<unknown>) => {
  const finds: unknown[][] = [];
  const queue = {
    findByTenantIdAndExecutionId: (...args: unknown[]) => {
      finds.push(args);
      return found();
    },
  } as ChildExecutionQueueRepository;
  return { queue, finds };
};

const noQueue = queueOf(() => Promise.reject(new Error("the queue is not read")));

describe("#1366: a child's end announced by its worker", () => {
  it("a finish whose completion won is announced with its identity, its finish and the spend of the child alone", async () => {
    const { observer, claimed } = claimedOf();
    const last = { finish: "child-finish", usage: [inherited, one, two] };
    const pass = {
      end: { status: ExecutionRecordStatus.Answered },
      finished: { ...claimed, last },
    };

    await announcePass(noQueue.queue, pass as never, true);

    expect(observer.onExecutionEnd).toHaveBeenCalledTimes(1);
    const [event] = observer.onExecutionEnd.mock.calls[0] ?? [];
    expect(event).toMatchObject({
      ...IDENTITY,
      finish: { name: "child-finish", kind: "workflow-finish" },
    });
    expect(event?.spend.totalUsd).toBe(6);
    expect(event?.spend.calls).toBe(2);
    expect(observer.onExecutionError).not.toHaveBeenCalled();
    expect(noQueue.finds).toEqual([]);
  });

  it("a finish whose completion lost is not announced", async () => {
    const { observer, claimed } = claimedOf();
    const pass = {
      end: { status: ExecutionRecordStatus.Answered },
      finished: { ...claimed, last: { finish: "f", usage: [] } },
    };

    await announcePass(noQueue.queue, pass as never, false);

    expect(observer.onExecutionEnd).not.toHaveBeenCalled();
    expect(observer.onExecutionError).not.toHaveBeenCalled();
  });

  it("a pass that finished nothing announces no end", async () => {
    const { observer } = claimedOf();

    await announcePass(noQueue.queue, { end: { status: ExecutionRecordStatus.Paused } }, true);

    expect(observer.onExecutionEnd).not.toHaveBeenCalled();
  });

  it("a finish is announced to no one when its workflow has no observer", async () => {
    const { claimed } = claimedOf();
    const bare: ClaimedChild = { ...claimed, deps: {} as GraphDeps<string> };
    const pass = {
      end: { status: ExecutionRecordStatus.Answered },
      finished: { ...bare, last: { finish: "f", usage: [] } },
    };

    await expect(announcePass(noQueue.queue, pass as never, true)).resolves.toBeUndefined();
  });
});

describe("#1366: a child cancelled with its tree is announced by the worker that stopped it", () => {
  const cancelled = new ExecutionCancelledError({ message: "the tree was cancelled" });

  it("when its row went with the tree: onExecutionError with the cancellation and nothing to undo", async () => {
    const { observer, claimed } = claimedOf();
    const { queue, finds } = queueOf(() => Promise.resolve(undefined));
    const pass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(claimed, cancelled),
    };

    await announcePass(queue, pass as never, false);

    expect(finds).toEqual([["acme", "child-1"]]);
    expect(observer.onExecutionError).toHaveBeenCalledExactlyOnceWith({
      ...IDENTITY,
      error: cancelled,
      compensations: [],
    });
    expect(observer.onExecutionEnd).not.toHaveBeenCalled();
  });

  it("not while its row is there: its parent announces it", async () => {
    const { observer, claimed } = claimedOf();
    const { queue } = queueOf(() => Promise.resolve(row));
    const pass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(claimed, cancelled),
    };

    await announcePass(queue, pass as never, false);

    expect(observer.onExecutionError).not.toHaveBeenCalled();
  });

  it("not when the row cannot be read: at most once, never twice", async () => {
    const { observer, claimed } = claimedOf();
    const { queue } = queueOf(() => Promise.reject(new Error("the store is down")));
    const pass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(claimed, cancelled),
    };

    await announcePass(queue, pass as never, false);

    expect(observer.onExecutionError).not.toHaveBeenCalled();
  });

  it("not when its completion won: nothing to announce as cancelled, and the row is not read", async () => {
    const { observer, claimed } = claimedOf();
    const pass = {
      end: { status: ExecutionRecordStatus.Answered },
      cancelled: cancelledOf(claimed, cancelled),
    };

    await announcePass(noQueue.queue, pass as never, true);

    expect(observer.onExecutionError).not.toHaveBeenCalled();
    expect(noQueue.finds).toEqual([]);
  });

  it("a pass that was not cancelled announces no cancellation, and its row is not read", async () => {
    const { observer } = claimedOf();

    await announcePass(noQueue.queue, { end: { status: ExecutionRecordStatus.Failed } }, false);

    expect(observer.onExecutionError).not.toHaveBeenCalled();
    expect(noQueue.finds).toEqual([]);
  });

  it("is announced to no one when its workflow has no observer", async () => {
    const { claimed } = claimedOf();
    let contextsRead = false;
    const bare: ClaimedChild = {
      ...claimed,
      deps: {} as GraphDeps<string>,
      run: asFixture<RemoteChildRun>({
        ...claimed.run,
        initial: {
          ...claimed.run.initial,
          get contexts() {
            contextsRead = true;
            return undefined;
          },
        },
      }),
    };
    const { queue, finds } = queueOf(() => Promise.resolve(undefined));
    const pass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(bare, cancelled),
    };

    await expect(announcePass(queue, pass as never, false)).resolves.toBeUndefined();
    expect(finds).toEqual([]);
    expect(contextsRead).toBe(false);
  });

  it("when its row is gone and trees are present, claims once and suppresses duplicates or store errors", async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const { observer, claimed } = claimedOf();
    const withTrees: ClaimedChild = {
      ...claimed,
      deps: asFixture<GraphDeps<string>>({ ...claimed.deps, compensation: { trees } }),
    };
    const { queue } = queueOf(() => Promise.resolve(undefined));
    const pass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(withTrees, cancelled),
    };

    await announcePass(queue, pass as never, false);
    await announcePass(queue, pass as never, false);
    expect(observer.onExecutionError).toHaveBeenCalledTimes(1);

    const errTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    vi.spyOn(errTrees, "saveIfAbsentInTree").mockRejectedValueOnce(new Error("down"));
    const errChild: ClaimedChild = {
      ...claimed,
      deps: asFixture<GraphDeps<string>>({ ...claimed.deps, compensation: { trees: errTrees } }),
    };
    await announcePass(
      queue,
      {
        end: { status: ExecutionRecordStatus.Failed },
        cancelled: cancelledOf(errChild, cancelled),
      } as never,
      false,
    );
    expect(observer.onExecutionError).toHaveBeenCalledTimes(1);
  });

  it("when completion won with trees present, announces only if non-undoable or unwinding, and claims once", async () => {
    const undoableNode = {
      declaration: { kind: ComponentKind.Action, options: { compensateWith: Date } },
    };
    const plainGraph = { nodes: new Map() };
    const undoGraph = { nodes: new Map([["pay", undoableNode]]) };
    const tree = { tenantId: "acme", rootExecutionId: "root-1" };

    // Non-undoable child announces even when tree is not unwinding, and only once
    const plainTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const sPlain = claimedOf();
    const plainChild: ClaimedChild = {
      ...sPlain.claimed,
      deps: asFixture<GraphDeps<string>>({
        ...sPlain.claimed.deps,
        graph: plainGraph,
        compensation: { trees: plainTrees },
      }),
    };
    const plainPass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(plainChild, cancelled),
    };
    await announcePass(noQueue.queue, plainPass as never, true);
    await announcePass(noQueue.queue, plainPass as never, true);
    expect(sPlain.observer.onExecutionError).toHaveBeenCalledTimes(1);

    // Undoable child does NOT announce when tree is not unwinding (or when reading unwind fails)
    const undoTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const sUndo = claimedOf();
    const undoChild: ClaimedChild = {
      ...sUndo.claimed,
      deps: asFixture<GraphDeps<string>>({
        ...sUndo.claimed.deps,
        graph: undoGraph,
        compensation: { trees: undoTrees },
      }),
    };
    const undoPass = {
      end: { status: ExecutionRecordStatus.Failed },
      cancelled: cancelledOf(undoChild, cancelled),
    };
    await announcePass(noQueue.queue, undoPass as never, true);
    expect(sUndo.observer.onExecutionError).not.toHaveBeenCalled();

    const findSpy = vi.spyOn(undoTrees, "findByIdInTree").mockRejectedValueOnce(new Error("down"));
    await announcePass(noQueue.queue, undoPass as never, true);
    expect(sUndo.observer.onExecutionError).not.toHaveBeenCalled();
    findSpy.mockRestore();

    // Once tree is marked unwinding, undoable child announces once
    await markUnwinding({ trees: undoTrees, tree, key: UNWINDING_KEY }, unwindingMarkOf(cancelled));
    await announcePass(noQueue.queue, undoPass as never, true);
    expect(sUndo.observer.onExecutionError).toHaveBeenCalledTimes(1);

    // Claim write failure suppresses announcement
    const failTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await markUnwinding({ trees: failTrees, tree, key: UNWINDING_KEY }, unwindingMarkOf(cancelled));
    vi.spyOn(failTrees, "saveIfAbsentInTree").mockRejectedValueOnce(new Error("write down"));
    const sFail = claimedOf();
    const failChild: ClaimedChild = {
      ...sFail.claimed,
      deps: asFixture<GraphDeps<string>>({
        ...sFail.claimed.deps,
        graph: undoGraph,
        compensation: { trees: failTrees },
      }),
    };
    await announcePass(
      noQueue.queue,
      {
        end: { status: ExecutionRecordStatus.Failed },
        cancelled: cancelledOf(failChild, cancelled),
      } as never,
      true,
    );
    expect(sFail.observer.onExecutionError).not.toHaveBeenCalled();
  });
});

describe("#1366: the cancellation a failed pass ended with", () => {
  it("is the claimed child with the error, when a cancellation stopped it, and none for any other failure", () => {
    const { claimed } = claimedOf();
    const error = new ExecutionCancelledError();

    expect(cancelledOf(claimed, error)).toEqual({ ...claimed, error });
    expect(cancelledOf(claimed, new Error("boom"))).toBeUndefined();
    expect(cancelledOf(claimed, "cancelled")).toBeUndefined();
    expect(cancelledOf(claimed, undefined)).toBeUndefined();
  });
});
