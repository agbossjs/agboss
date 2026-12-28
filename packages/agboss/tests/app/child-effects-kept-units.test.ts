/**
 * #1850 — unit tests for `childEffectsKept` covering every branch of `stepsReturned`, `isEnding`,
 * `toldOfLate`, `notKeptOf`, and the main handoff/keep paths.
 */
import { describe, expect, it, vi } from "vitest";
import { childEffectsKept, type StoppedChild } from "../../src/app/remote/child-effects-kept.js";
import type { ClaimedChild } from "../../src/app/remote/child-end-event.js";
import type { AppDeps } from "../../src/app/app-deps.js";
import type { HeldExecutionLease } from "../../src/app/execution-leases.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../src/flow/compensation.js";
import {
  childUnwindingKeyOf,
  UNWINDING_KEY,
} from "../../src/flow/runtime/compensation/unwinding-marks.js";
import { CANCEL_REQUEST_KEY } from "../../src/app/interrupt-requests.js";
import {
  recordDeclaration,
  type ComponentDeclaration,
} from "../../src/flow/decorators/declaration.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { StepEntries, type StepEntry } from "../../src/flow/runtime/step-entries.js";
import { noteUnkeptUndoable } from "../../src/flow/runtime/step-entries.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import { asFixture } from "../helpers/as-fixture.js";
import { unknownEffectsOf } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { emptyCheckpoint } from "../../src/langchain-adapter/index.js";
import { runConfig } from "../../src/run/paused.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const ROOT = "root-1";
const CHILD = "child-1";
const OTHER = "child-2";
const TENANT = "acme";
const TREE = { tenantId: TENANT, rootExecutionId: ROOT };

class RefundAction {
  readonly kind = "refund";
}
class PayAction {
  readonly kind = "pay";
}
recordDeclaration(
  RefundAction,
  asFixture<ComponentDeclaration>({
    kind: ComponentKind.Action,
    options: { name: "refund-action", description: "refund" },
  }),
);
recordDeclaration(
  PayAction,
  asFixture<ComponentDeclaration>({
    kind: ComponentKind.Action,
    options: { name: "pay-action", description: "pay", compensateWith: RefundAction },
  }),
);
const UNDOABLE_NODE = {
  declaration: { kind: ComponentKind.Action, options: { compensateWith: RefundAction } },
  component: PayAction,
};

const entryOf = (
  key: string,
  executionId: string,
  status: CompensationEntryStatus = CompensationEntryStatus.Open,
  sequence = 1,
): CompensationEntry =>
  asFixture<CompensationEntry>({
    key,
    executionId,
    status,
    sequence,
    action: `${key}-action`,
  });

const stepOf = (overrides: Partial<StepEntry> = {}): StepEntry => ({
  tenantId: TENANT,
  rootExecutionId: ROOT,
  executionId: CHILD,
  nodeId: "pay",
  visitNumber: 1,
  scopeKey: "child-scope",
  isUndoable: true,
  ...overrides,
});

function deferred() {
  let resolve!: () => void;
  const promise = new Promise<undefined>((res) => {
    resolve = () => {
      res(undefined);
    };
  });
  return { promise, resolve };
}

function remoteChildrenOf(options: {
  queueFind?: (tenantId: string, executionId: string) => Promise<unknown>;
  queueFindAll?: (
    tenantId: string,
    rootExecutionId: string,
  ) => Promise<readonly { executionId: string }[]>;
  remoteChildren?: AppDeps["remoteChildren"];
}): AppDeps["remoteChildren"] {
  if ("remoteChildren" in options) return options.remoteChildren;
  if (options.queueFind === undefined && options.queueFindAll === undefined) return undefined;
  return asFixture<AppDeps["remoteChildren"]>({
    queue: {
      findByTenantIdAndExecutionId:
        options.queueFind ?? (() => Promise.resolve({ executionId: CHILD })),
      findAllByTenantIdAndRootExecutionId: options.queueFindAll ?? (() => Promise.resolve([])),
    },
  });
}

function makeLease(options: {
  leaseSignal?: AbortSignal;
  leaveToExpire?: (reason: unknown) => void;
  unkept?: readonly string[];
  renewNow?: () => Promise<void>;
}) {
  const leaseController = new AbortController();
  const leaseObj = asFixture<HeldExecutionLease>({
    scopeKey: "child-scope",
    signal: options.leaseSignal ?? leaseController.signal,
    leaveToExpire: options.leaveToExpire ?? vi.fn(),
    renewNow: options.renewNow ?? (() => Promise.resolve()),
  });
  for (const name of options.unkept ?? []) noteUnkeptUndoable(leaseObj, name);
  return { leaseController, leaseObj };
}

function makeChild(options: {
  canHold?: boolean;
  closedWhere?: StepEntries["visits"]["closedWhere"];
  leaseSignal?: AbortSignal;
  interruption?: AbortSignal;
  trees?: InMemoryExecutionTreeRepository | undefined;
  compensation?: AppDeps["compensation"];
  queueFind?: (tenantId: string, executionId: string) => Promise<unknown>;
  queueFindAll?: (
    tenantId: string,
    rootExecutionId: string,
  ) => Promise<readonly { executionId: string }[]>;
  remoteChildren?: AppDeps["remoteChildren"];
  saver?: SqliteCheckpointSaver;
  registry?: CompensationRegistry;
  leave?: () => void;
  leaveToExpire?: (reason: unknown) => void;
  unkept?: readonly string[];
  renewNow?: () => Promise<void>;
}) {
  const log = { error: vi.fn(), warn: vi.fn(), info: vi.fn(), debug: vi.fn() };
  const registry = options.registry ?? new CompensationRegistry();
  const enterChildSpy = vi
    .spyOn(registry, "enterChild")
    .mockImplementation(() => options.leave ?? (() => undefined));
  const stepEntries =
    options.closedWhere === undefined
      ? undefined
      : asFixture<StepEntries>({ visits: { closedWhere: options.closedWhere } });
  const compensation =
    "compensation" in options
      ? options.compensation
      : asFixture<AppDeps["compensation"]>({ trees: options.trees, registry });

  const rootDeps = asFixture<AppDeps>({
    config: { version: "1" },
    build: { buildId: "b-1" },
    log,
    compensation,
    stepEntries,
    remoteChildren: remoteChildrenOf(options),
    pause: options.saver === undefined ? undefined : { checkpointer: options.saver },
  });

  const { leaseController, leaseObj } = makeLease(options);
  const claimed = asFixture<ClaimedChild>({
    row: { tenantId: TENANT, rootExecutionId: ROOT, executionId: CHILD, rootWorkflow: "root" },
    run: { threadId: "t-1" },
    deps: {
      graph: { nodes: options.canHold === false ? new Map() : new Map([["pay", UNDOABLE_NODE]]) },
    },
  });

  const child = asFixture<StoppedChild>({
    parts: { registry: {}, serde: {} },
    claimed,
    rootDeps,
    lease: leaseObj,
    signal: new AbortController().signal,
    interruption: options.interruption ?? new AbortController().signal,
  });

  return { child, log, enterChildSpy, leaseController, registry };
}

describe("#1850: childEffectsKept", () => {
  it("returns immediately when the child cannot hold entries", async () => {
    const closedWhere = vi.fn(() => Promise.resolve([]));
    const leaveToExpire = vi.fn();
    const { child } = makeChild({ canHold: false, closedWhere, leaveToExpire });

    await childEffectsKept(child);
    expect(closedWhere).not.toHaveBeenCalled();
    expect(leaveToExpire).not.toHaveBeenCalled();
  });

  it("passes a scopeKey filter and AbortSignal combining lease.signal and interruption", async () => {
    let seenPred: ((entry: StepEntry) => boolean) | undefined;
    let seenSignal: AbortSignal | undefined;
    const closedWhere = vi.fn(
      (_tree: unknown, pred: (entry: StepEntry) => boolean, signal: AbortSignal) => {
        seenPred = pred;
        seenSignal = signal;
        return Promise.resolve([]);
      },
    );
    const interruption = new AbortController();
    const { child, leaseController } = makeChild({
      closedWhere,
      interruption: interruption.signal,
      compensation: undefined,
    });

    await childEffectsKept(child);
    expect(closedWhere).toHaveBeenCalledOnce();
    expect(seenPred?.(stepOf({ scopeKey: "child-scope" }))).toBe(true);
    expect(seenPred?.(stepOf({ scopeKey: "other-scope" }))).toBe(false);
    expect(seenSignal?.aborted).toBe(false);
    interruption.abort("stopping");
    expect(seenSignal?.aborted).toBe(true);
    expect(leaseController.signal.aborted).toBe(false);
  });

  it("keeps the lease from expiring only when steps are still open, passing interruption.reason", async () => {
    const reason = new Error("shutdown");
    const interruption = new AbortController();
    interruption.abort(reason);
    const leaveToExpire = vi.fn();

    const closed = makeChild({
      closedWhere: () => Promise.resolve([]),
      compensation: undefined,
      interruption: interruption.signal,
      leaveToExpire,
    });
    await childEffectsKept(closed.child);
    expect(leaveToExpire).not.toHaveBeenCalled();

    const open = makeChild({
      closedWhere: () => Promise.resolve([stepOf()]),
      compensation: undefined,
      interruption: interruption.signal,
      leaveToExpire,
    });
    await childEffectsKept(open.child);
    expect(leaveToExpire).toHaveBeenCalledExactlyOnceWith(reason);
  });

  it("keeps homeless entries in tree only when homeless is non-empty and trees is defined", async () => {
    const saver = new SqliteCheckpointSaver(connectionTo(temporarySqlitePath()));
    const config = runConfig(ROOT, TENANT);
    await saver.put(
      { configurable: { checkpoint_ns: "", ...config.configurable } },
      { ...emptyCheckpoint(), channel_values: { runId: ROOT, compensations: [] } },
      { source: "loop", step: 0, parents: {} },
    );

    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const registry = new CompensationRegistry();
    // orphan execution id not in checkpoint
    registry.write(TREE, [entryOf("pay", CHILD)]);

    const withTrees = makeChild({
      closedWhere: () => Promise.resolve([]),
      trees,
      saver,
      registry,
    });
    await childEffectsKept(withTrees.child);
    expect((await unknownEffectsOf({ trees, tree: TREE })).effects).toEqual([
      { name: "pay-action", executionId: CHILD },
    ]);

    // trees undefined: does not crash or write unknown effects
    const noTrees = makeChild({
      closedWhere: () => Promise.resolve([]),
      trees: undefined,
      saver,
      registry,
    });
    await expect(childEffectsKept(noTrees.child)).resolves.toBeUndefined();
    expect(noTrees.log.error).toHaveBeenCalledOnce();

    // homeless empty with trees defined: keeps no unknown effects and skips reading tree lists
    const emptyTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const findSpy = vi.spyOn(emptyTrees, "findByIdInTree");
    const emptyReg = new CompensationRegistry();
    const empty = makeChild({
      closedWhere: () => Promise.resolve([]),
      trees: emptyTrees,
      saver,
      registry: emptyReg,
    });
    await childEffectsKept(empty.child);
    expect(findSpy).not.toHaveBeenCalled();
    expect((await unknownEffectsOf({ trees: emptyTrees, tree: TREE })).effects).toEqual([]);
  });

  it("enters toldOfLate when unkept is non-empty even without lease abort, filters undoable open steps and other queued children, and calls leave", async () => {
    const done = deferred();
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, { at: 1 });
    const registry = new CompensationRegistry();
    registry.write(TREE, [
      entryOf("mine", CHILD),
      entryOf("other-child", OTHER),
      entryOf("detached", "orphan-id"),
    ]);

    const saver = new SqliteCheckpointSaver(connectionTo(temporarySqlitePath()));
    const config = runConfig(ROOT, TENANT);
    await saver.put(
      { configurable: { checkpoint_ns: "", ...config.configurable } },
      { ...emptyCheckpoint(), channel_values: { runId: ROOT, compensations: [] } },
      { source: "loop", step: 0, parents: {} },
    );

    const calls: number[] = [];
    const { child, log, enterChildSpy } = makeChild({
      saver,
      closedWhere: () => {
        calls.push(1);
        return Promise.resolve([
          stepOf({ nodeId: "undoable-step", isUndoable: true }),
          stepOf({ nodeId: "plain-step", isUndoable: false }),
          stepOf({ nodeId: "unset-step", isUndoable: undefined }),
        ]);
      },
      trees,
      registry,
      unkept: ["unkept-step"],
      queueFindAll: () => Promise.resolve([{ executionId: CHILD }, { executionId: OTHER }]),
      leave: () => {
        done.resolve();
      },
    });

    await childEffectsKept(child);
    await done.promise;

    expect(enterChildSpy).toHaveBeenCalledExactlyOnceWith(TREE, "child-scope");
    expect(log.error).toHaveBeenCalledOnce();
    const [code, message, meta] = log.error.mock.calls[0] ?? [];
    expect(code).toBe("execution.undo-not-kept");
    expect(message).toContain("its instance lost the lease while it ran: outcome not recorded");
    expect(message).toContain("undoable-step");
    expect(message).toContain("unkept-step");
    expect(message).toContain("mine-action");
    expect(message).toContain("detached-action");
    expect(message).not.toContain("plain-step");
    expect(message).not.toContain("unset-step");
    expect(message).not.toContain("other-child-action");
    expect(meta).toEqual({ executionId: ROOT, tenantId: TENANT });
  });

  it("checks isEnding: false without trees or queue; true on UNWINDING_KEY, childUnwindingKeyOf, or missing queue row; skips log when actions empty", async () => {
    const runLate = async (opts: {
      trees?: InMemoryExecutionTreeRepository | undefined;
      queueFind?: (t: string, e: string) => Promise<unknown>;
      remoteChildren?: AppDeps["remoteChildren"];
      unkept?: readonly string[];
    }) => {
      const done = deferred();
      const { child, log } = makeChild({
        closedWhere: () => Promise.resolve([]),
        leaseSignal: AbortSignal.abort(),
        unkept: opts.unkept ?? ["act"],
        trees: opts.trees,
        queueFind: opts.queueFind,
        ...("remoteChildren" in opts ? { remoteChildren: opts.remoteChildren } : {}),
        leave: () => {
          done.resolve();
        },
      });
      await childEffectsKept(child);
      await done.promise;
      return log.error;
    };

    // trees undefined -> not ending
    expect(await runLate({ trees: undefined })).not.toHaveBeenCalled();

    // trees empty + remoteChildren undefined -> not ending
    const emptyTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    expect(await runLate({ trees: emptyTrees, remoteChildren: undefined })).not.toHaveBeenCalled();

    // trees empty + queue row still present -> not ending
    expect(
      await runLate({
        trees: emptyTrees,
        queueFind: () => Promise.resolve({ executionId: CHILD }),
      }),
    ).not.toHaveBeenCalled();

    // trees empty + queue row missing -> ending
    const findSpy = vi.fn(() => Promise.resolve(undefined));
    expect(await runLate({ trees: emptyTrees, queueFind: findSpy })).toHaveBeenCalledOnce();
    expect(findSpy).toHaveBeenCalledWith(TENANT, CHILD);

    // UNWINDING_KEY present -> ending
    const unwindTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await unwindTrees.saveIfAbsentInTree(TREE, UNWINDING_KEY, { at: 1 });
    expect(
      await runLate({
        trees: unwindTrees,
        queueFind: () => Promise.resolve({ executionId: CHILD }),
      }),
    ).toHaveBeenCalledOnce();

    // childUnwindingKeyOf present -> ending
    const childUnwindTrees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    await childUnwindTrees.saveIfAbsentInTree(TREE, childUnwindingKeyOf(CHILD), { at: 1 });
    expect(
      await runLate({
        trees: childUnwindTrees,
        queueFind: () => Promise.resolve({ executionId: CHILD }),
      }),
    ).toHaveBeenCalledOnce();

    // actions empty while ending -> no log and does not query tree ending state
    const unwindFindSpy = vi.spyOn(unwindTrees, "findByIdInTree");
    expect(await runLate({ trees: unwindTrees, unkept: [] })).not.toHaveBeenCalled();
    expect(unwindFindSpy).not.toHaveBeenCalled();
  });

  it("handles undefined compensation in toldOfLate and calls leave even when stepsReturned throws", async () => {
    const done = deferred();
    let call = 0;
    const { child } = makeChild({
      closedWhere: () => {
        call += 1;
        if (call === 2) return Promise.reject(new Error("store down"));
        return Promise.resolve([]);
      },
      leaseSignal: AbortSignal.abort(),
      leave: () => {
        done.resolve();
      },
    });
    await childEffectsKept(child);
    await done.promise;
    expect(call).toBe(2);

    // compensation undefined when lease aborted: does not throw or leak an unhandled rejection
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);
    try {
      const noComp = makeChild({
        closedWhere: () => Promise.resolve([]),
        leaseSignal: AbortSignal.abort(),
        compensation: undefined,
      });
      await expect(childEffectsKept(noComp.child)).resolves.toBeUndefined();
      await new Promise<void>((resolve) => setImmediate(resolve));
      expect(unhandled).toEqual([]);
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("passes exact { tenantId, rootExecutionId } to interruptOf and findByIdInTree, and handles undefined queueFindAll", async () => {
    const done = deferred();
    const findByIdInTree = vi.fn(() => Promise.resolve(undefined));
    const trees = asFixture<InMemoryExecutionTreeRepository>({ findByIdInTree });
    const registry = new CompensationRegistry();
    registry.write(TREE, [entryOf("mine", CHILD)]);
    const { child } = makeChild({
      closedWhere: () => Promise.resolve([]),
      leaseSignal: AbortSignal.abort(),
      unkept: ["act"],
      trees,
      registry,
      remoteChildren: undefined,
      leave: () => {
        done.resolve();
      },
    });
    await childEffectsKept(child);
    await done.promise;
    expect(findByIdInTree).toHaveBeenCalledWith(TREE, CANCEL_REQUEST_KEY);
    expect(findByIdInTree).toHaveBeenCalledWith(TREE, UNWINDING_KEY);
    expect(findByIdInTree).toHaveBeenCalledWith(TREE, childUnwindingKeyOf(CHILD));
  });
});
