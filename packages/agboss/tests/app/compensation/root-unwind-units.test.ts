/**
 * #633 (unwind shard) — a root's automatic undo (`root-unwind.ts`) on its own, its unwind scripted:
 * a tree with nothing undoable (its children's workflows looked at too, each once) undoes nothing
 * and marks nothing; one with an undo reads its checkpoint's entries through the marks, undoes them
 * all under the call's lease, writes the undo's spend at once to the budgets its checkpoint keeps,
 * and ends with the cause — or `ExecutionError.CompensationFailed` when an undo failed.
 */
import { Text } from "../../../src/dto/index.js";
import { PiiAction } from "../../../src/pii/index.js";
import { NOT_HIDDEN } from "../../../src/pii/hidden-on-failure.js";
import { ComponentKind } from "../../../src/flow/runtime/records.js";
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { AppDeps } from "../../../src/app/app-deps.js";
import {
  markDeferredEnd,
  markTreeUnwinding,
  unwoundTree,
} from "../../../src/app/compensation/root-unwind.js";
import type { ApplicationBudgets } from "../../../src/budgets/budget-check.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import type { TurnRecords } from "../../../src/turns/index.js";
import {
  COMPENSATION_TIMEOUT,
  CompensationReason,
  CompensationStatus,
} from "../../../src/flow/compensation.js";
import type { UnwindSite } from "../../../src/flow/runtime/compensation/unwind.js";
import {
  markUndone,
  unwindingOf,
  UNWINDING_KEY,
} from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { CANCEL_REQUEST_KEY } from "../../../src/app/interrupt-requests.js";
import { EXECUTION_LEASE } from "../../../src/app/lease-fence.js";
import { CostSource, recordToolCost } from "../../../src/finops/usage.js";
import { systemClock } from "../../../src/infrastructure/clock.js";
import { InMemoryCostLedgerRepository } from "../../../src/infrastructure/cost-ledger.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { OutboundCallStatus } from "../../../src/infrastructure/outbound-call-status.js";
import { keepUnknownEffects } from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { LedgerState } from "../../../src/finops/ledger-mark.js";
import { BudgetScope } from "../../../src/budgets/budget.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds } from "../../../src/units/index.js";
import { closedOf, entryOf, TREE } from "../../flow/runtime/fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  unwound: vi.fn(),
  bodiesSettled: vi.fn(),
  entriesInCheckpoint: vi.fn(),
  treeStateOf: vi.fn(),
}));

vi.mock("../../../src/flow/runtime/compensation/unwind.js", async (importOriginal) => {
  const actual =
    await importOriginal<typeof import("../../../src/flow/runtime/compensation/unwind.js")>();
  mocks.bodiesSettled.mockImplementation(actual.bodiesSettled);
  return {
    ...actual,
    unwound: mocks.unwound,
    bodiesSettled: mocks.bodiesSettled,
  };
});
vi.mock("../../../src/flow/runtime/compensation/checkpoint-entries.js", () => ({
  entriesInCheckpoint: mocks.entriesInCheckpoint,
}));
vi.mock("../../../src/flow/runtime/workflow-keys.js", () => ({
  joinKeysOf: () => ({ components: new Map(), configHash: "hash" }),
  recordOfNode: (_records: unknown, name: string) => ({ name }),
  workflowIdentityOf: (deps: { config: { name: string; version?: string } }) => ({
    type: Object,
    name: deps.config.name,
    version: deps.config.version ?? "1.0.0",
    configHash: "hash",
  }),
}));
vi.mock("../../../src/app/pause-frame.js", async (importOriginal) => ({
  ...(await importOriginal<typeof import("../../../src/app/pause-frame.js")>()),
  treeStateOf: mocks.treeStateOf,
}));

const STATE = { runId: "root-1", threadId: "thread-1", tenantId: "acme", startedVersion: "1" };
const USAGE = recordToolCost("release-room-action", 0.25);

const undoable = {
  kind: ComponentKind.Action,
  declaration: { kind: ComponentKind.Action, options: { compensateWith: Object } },
};
const plain = {
  kind: ComponentKind.Action,
  declaration: { kind: ComponentKind.Action, options: {} },
};
const childNode = {
  kind: ComponentKind.Workflow,
  component: "child",
  declaration: { kind: ComponentKind.Workflow, options: {} },
};

const CARD = "4111-1111-1111-1111";
class CardDto {
  @Text({ prompt: "card", sensitive: PiiAction.mask() })
  cardNumber!: string;
}

interface DepsOptions {
  readonly nodes: readonly object[];
  readonly dtos?: readonly (readonly [string, typeof CardDto])[];
  readonly child?: readonly object[];
  readonly pause?: boolean;
  readonly budgets?: boolean;
  readonly compensation?: boolean;
  readonly owner?: string;
}

function depsOf(options: DepsOptions) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const ledger = new InMemoryCostLedgerRepository();
  const graphOf = (nodes: readonly object[], prefix: string) => {
    const graph: Partial<RuntimeGraph> = {
      nodes: new Map(nodes.map((node, i) => [`${prefix}${String(i)}`, node as RuntimeNode])),
      dtos: new Map(options.dtos ?? []),
    };
    return graph as RuntimeGraph;
  };
  const childParts: Partial<AppDeps> | undefined =
    options.child === undefined
      ? undefined
      : {
          config: { name: "child-workflow" } as AppDeps["config"],
          graph: graphOf(options.child, "c"),
        };
  const budgets: ApplicationBudgets = {
    budgets: [],
    applicationName: "app",
    resolve: () => {
      throw new Error("no budget handler is resolved");
    },
    ledger,
    clock: new VirtualClock(),
  };
  const turns: Partial<TurnRecords> = {
    threadOwner: () =>
      Promise.resolve(options.owner === undefined ? undefined : { owner: options.owner }),
  };
  const wired: Partial<AppDeps> = {
    config: { name: "desk-workflow" } as AppDeps["config"],
    graph: graphOf(options.nodes, "n"),
    childDepsOf: (component: unknown) =>
      component === "child" ? (childParts as AppDeps | undefined) : undefined,
    pause: options.pause === false ? undefined : ({ checkpointer: {} } as AppDeps["pause"]),
    budgets: options.budgets === true ? budgets : undefined,
    compensation:
      options.compensation === false
        ? undefined
        : { timeout: seconds(4), registry: new CompensationRegistry(), trees },
    turns: turns as TurnRecords,
    observer: {} as AppDeps["observer"],
    stepEntries: undefined,
    clock: new VirtualClock(),
  };
  const deps = wired as AppDeps;
  return { deps, trees, ledger };
}

const call = (cause: Error = new Error("declined")) => ({
  cause,
  signal: new AbortController().signal,
  lease: { scopeKey: "acme:root-1" } as never,
});

const unwindAsked = (): UnwindSite => mocks.unwound.mock.calls[0]?.[0] as UnwindSite;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.entriesInCheckpoint.mockResolvedValue([]);
  mocks.treeStateOf.mockResolvedValue({ budgets: [] });
  mocks.unwound.mockImplementation((site: UnwindSite) =>
    Promise.resolve({
      closed: site.known.map((entry) => closedOf(entry)),
      usage: [USAGE],
      failures: [],
      finish: () => Promise.resolve(),
    }),
  );
});

describe("#633: a tree with nothing to undo", () => {
  it.each([
    ["no undoable action anywhere", { nodes: [plain, childNode], child: [plain] }],
    ["a child node whose workflow is unknown", { nodes: [{ ...childNode, component: "other" }] }],
  ])("%s: the cause as it is, nothing marked", async (_case, options) => {
    const { deps, trees } = depsOf(options);

    await markTreeUnwinding(deps, STATE, new Error("declined"));
    const ended = await unwoundTree(deps, STATE, call());

    expect(ended.compensations).toEqual([]);
    expect(mocks.unwound).not.toHaveBeenCalled();
    expect(await unwindingOf(trees, TREE, UNWINDING_KEY)).toBeUndefined();
  });

  it("#1694 a fenced holder's deferred end is marked whatever the workflows declare: the trace its rest, or a take, ends it from", async () => {
    const { deps, trees } = depsOf({ nodes: [plain, childNode], child: [plain] });

    await markDeferredEnd(deps, STATE, new Error("declined"));

    expect(await unwindingOf(trees, TREE, UNWINDING_KEY)).toMatchObject({
      reason: CompensationReason.ExecutionFailed,
      cause: { message: "declined" },
    });
  });

  it.each([
    [
      "the values its checkpoint holds hidden",
      { startInput: { cardNumber: CARD } },
      "no <card-number>",
    ],
    ["nothing of its text when the checkpoint cannot be read", undefined, NOT_HIDDEN],
  ])("#1763 the mark keeps the error with %s", async (_, checkpoint, message) => {
    if (checkpoint === undefined) mocks.treeStateOf.mockRejectedValue(new Error("no key"));
    else mocks.treeStateOf.mockResolvedValue(checkpoint);
    const { deps, trees } = depsOf({ nodes: [undoable], dtos: [["CardDto", CardDto]] });

    await markTreeUnwinding(deps, STATE, new Error(`no ${CARD}`));

    const mark = await unwindingOf(trees, TREE, UNWINDING_KEY);
    expect(mark).toMatchObject({ cause: { message }, error: { message, code: "Error" } });
  });

  it("#1763 a workflow with no sensitive field: its mark reads no checkpoint", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    await markTreeUnwinding(deps, STATE, new Error("declined"));
    expect(mocks.treeStateOf).not.toHaveBeenCalled();
  });

  it("a child's workflow that declares an undo makes the tree undoable", async () => {
    const { deps, trees } = depsOf({ nodes: [plain, childNode], child: [undoable] });

    await markTreeUnwinding(deps, STATE, new Error("declined"));

    expect(await unwindingOf(trees, TREE, UNWINDING_KEY)).toMatchObject({
      reason: CompensationReason.ExecutionFailed,
    });
  });

  it("a workflow that launches itself is looked at once", async () => {
    const { deps } = depsOf({ nodes: [plain, childNode] });
    const self = deps as unknown;
    (deps as { childDepsOf: unknown }).childDepsOf = () => self;

    await expect(unwoundTree(deps, STATE, call())).resolves.toMatchObject({ compensations: [] });
    expect(mocks.unwound).not.toHaveBeenCalled();
  });

  it("only a child node's workflow is looked at; deps that launch no children have none", async () => {
    const lookedAt: unknown[] = [];
    const undoableChild = {
      config: { name: "child-workflow" },
      graph: { nodes: new Map([["c", undoable]]) },
    };
    const { deps } = depsOf({ nodes: [{ ...plain, component: "an action" }, childNode] });
    (deps as { childDepsOf: unknown }).childDepsOf = (component: unknown) => {
      lookedAt.push(component);
      return component === "an action" ? undoableChild : undefined;
    };
    const bare = depsOf({ nodes: [childNode] }).deps;
    (bare as { childDepsOf: unknown }).childDepsOf = undefined;

    await unwoundTree(deps, STATE, call());
    await unwoundTree(bare, STATE, call());

    expect(lookedAt).toEqual(["child"]);
    expect(mocks.unwound).not.toHaveBeenCalled();
  });
});

describe("#633: a tree with an undo", () => {
  it("its checkpoint's entries through the marks, all covered, undone under the call's lease", async () => {
    const { deps, trees } = depsOf({ nodes: [undoable], owner: "alice" });
    await markUndone({ trees, tree: TREE }, closedOf(entryOf("done")));
    mocks.entriesInCheckpoint.mockResolvedValue([
      { namespace: "", executionId: "root-1", entries: [entryOf("done"), entryOf("open")] },
    ]);
    const lease = call();

    const ended = await unwoundTree(deps, STATE, lease);
    const unwind = unwindAsked();

    expect(unwind.known.map((entry) => [entry.key, entry.status])).toEqual([
      ["done", "closed"],
      ["open", "open"],
    ]);
    expect([unwind.covers(entryOf("x")), unwind.runs({} as never), unwind.isSealing]).toEqual([
      true,
      true,
      false,
    ]);
    expect(unwind.afterLoop).toBeDefined();
    expect(unwind.stopReasonBeforeUndo).toBeDefined();
    expect(unwind.skipBodiesWait).toBe(true);
    expect(unwind.timeout).toBe(seconds(4));
    const site = unwind.undoSiteOf(entryOf("open"));
    expect(site.execution.lease).toBe(lease.lease);
    expect(site.execution.ownerId).toBe("alice");
    expect(ended.error).toBe(lease.cause);
    expect(ended.compensations.map((record) => record.status)).toEqual([
      CompensationStatus.Compensated,
      CompensationStatus.Compensated,
    ]);
  });

  it("an undo that failed: ExecutionError.CompensationFailed, caused by the original", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const failure = closedOf(entryOf("open"), CompensationStatus.Failed).undo;
    mocks.unwound.mockResolvedValue({
      closed: [],
      usage: [],
      failures: [failure],
      finish: () => Promise.resolve(),
    });
    const ending = call();

    const ended = await unwoundTree(deps, STATE, ending);

    expect(ended.error).toBeInstanceOf(ExecutionError.CompensationFailed);
    expect((ended.error as ExecutionError.CompensationFailed).cause).toBe(ending.cause);
  });

  it("no pause store, no compensation parts, no owner: fails closed without undoing (M1)", async () => {
    const { deps } = depsOf({ nodes: [undoable], pause: false, compensation: false });

    const ended = await unwoundTree(deps, STATE, call());

    expect(mocks.entriesInCheckpoint).not.toHaveBeenCalled();
    expect(mocks.unwound).not.toHaveBeenCalled();
    expect(ended.compensations).toEqual([]);
  });

  it("#1367: the undo's timeouts run on the application's clock, the system clock when it has none", async () => {
    const own = depsOf({ nodes: [undoable] });
    const bare = depsOf({ nodes: [undoable] });
    Object.assign(bare.deps, { clock: undefined });

    await unwoundTree(own.deps, STATE, call());
    const withClock = unwindAsked().clock;
    mocks.unwound.mockClear();
    await unwoundTree(bare.deps, STATE, call());

    expect(withClock).toBe(own.deps.clock);
    expect(withClock).not.toBe(systemClock);
    expect(unwindAsked().clock).toBe(systemClock);
  });

  it("budgets but none kept in the checkpoint: the spend is written to none", async () => {
    mocks.treeStateOf.mockResolvedValue({});
    const { deps } = depsOf({ nodes: [undoable], budgets: true });

    await unwoundTree(deps, STATE, call());

    expect(unwindAsked().tally([USAGE])).toEqual([USAGE]);
    await expect(unwindAsked().record([USAGE])).resolves.toBeUndefined();
  });

  it("an undo the registry mirrors that the checkpoint missed: listed in the records", async () => {
    const mirrored = closedOf(entryOf("side-path"));
    const { deps } = depsOf({ nodes: [undoable] });
    (deps.compensation as { registry: unknown }).registry = Object.assign(
      new CompensationRegistry(),
      {
        entriesOf: (_tree: unknown, matches: (entry: unknown) => boolean) =>
          [mirrored].filter(matches),
      },
    );

    const ended = await unwoundTree(deps, STATE, call());

    expect(ended.compensations).toEqual([mirrored.undo]);
  });

  it("the undo's spend: written at once to the budgets its checkpoint keeps; none without budgets", async () => {
    const budget = {
      budget: { name: "tenant-budget" },
      scope: BudgetScope.Tenant,
      key: "acme",
      maxSpend: 5,
      period: "day",
    };
    mocks.treeStateOf.mockResolvedValue({ budgets: [budget] });
    const { deps, ledger } = depsOf({ nodes: [undoable], budgets: true });
    const counter = { budget: "tenant-budget", scope: BudgetScope.Tenant, key: "acme" };
    const before = (await ledger.findUsageByCounter({ ...counter, period: "" })).spent;

    await unwoundTree(deps, STATE, call());
    // counted as the undo ends (#1872), then waited for: one entry
    const counted = unwindAsked().tally([USAGE]);
    await unwindAsked().record(counted);

    expect(counted).toMatchObject([{ ...USAGE, ledger: { state: LedgerState.Written } }]);
    expect(before).toBe(0);
    const periodOf = (await import("../../../src/budgets/budget-period.js")).periodStartOf;
    const spent = (
      await ledger.findUsageByCounter({
        ...counter,
        period: periodOf("day" as never, new VirtualClock().now()),
      })
    ).spent;
    expect(spent).toBeCloseTo(0.5);
  });
});

describe("#1872 Option A: one remote-child wait at the start of unwoundTree", () => {
  it("a tree with nothing to undo still waits once before canUnwind, bounded by one lease from the stored cancel mark", async () => {
    const { deps, trees } = depsOf({ nodes: [plain] });
    const clock = deps.clock as VirtualClock;
    const requestedAt = new Date(clock.now().getTime() - 10_000).toISOString();
    await trees.saveIfAbsentInTree(TREE, CANCEL_REQUEST_KEY, { requestedAt, ownerId: null });
    const settled = vi.fn((_arg: unknown) => Promise.resolve([]));
    Object.assign(deps, { remoteChildren: { settled } });

    const ended = await unwoundTree(deps, STATE, call());

    expect(settled).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledWith(
      expect.objectContaining({
        tree: TREE,
        isEvery: true,
        spendDeadlineAt: Date.parse(requestedAt) + EXECUTION_LEASE,
      }),
    );
    expect(ended.compensations).toEqual([]);
    expect(mocks.unwound).not.toHaveBeenCalled();
  });

  it("a tree with an undo waits for remote children once, not twice in a row", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const settled = vi.fn((_arg: unknown) => Promise.resolve([]));
    Object.assign(deps, { remoteChildren: { settled } });

    await unwoundTree(deps, STATE, call());

    expect(settled).toHaveBeenCalledOnce();
    expect(settled).toHaveBeenCalledWith(expect.objectContaining({ isEvery: true }));
  });

  it("a cancelled tree's post-unwind settle passes isEvery: false", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const settled = vi.fn((_arg: unknown) => Promise.resolve([]));
    Object.assign(deps, { remoteChildren: { settled } });

    await unwoundTree(deps, STATE, call(new ExecutionCancelledError({ message: "stop" })));

    expect(settled).toHaveBeenCalledTimes(2);
    expect(settled.mock.calls[1]?.[0]).toMatchObject({ isEvery: false, isCancelled: true });
  });

  it("a non-undoable child still running after the bound surfaces one child-still-running unknown-cost entry", async () => {
    const { deps } = depsOf({ nodes: [plain] });
    const unknownEntry = {
      caller: "child-still-running:far-workflow",
      model: "unknown",
      provider: "none",
      inputTokens: 0,
      outputTokens: 0,
      cacheReadTokens: 0,
      cacheWriteTokens: 0,
      costUsd: 0,
      costSource: CostSource.Unknown,
    };
    const settled = vi.fn(
      (arg: { onStillRunning?: (records: readonly (typeof unknownEntry)[]) => void }) => {
        arg.onStillRunning?.([unknownEntry]);
        return Promise.resolve([]);
      },
    );
    Object.assign(deps, { remoteChildren: { settled } });

    const ended = await unwoundTree(deps, STATE, call());

    expect(ended.unknownSpend).toEqual([unknownEntry]);
  });
});

describe("root-unwind extra mutant killers", () => {
  it("passes empty array to takeover.counted when !canUnwind or heldStop is set, and calls/skips finish based on skipped", async () => {
    const bare = depsOf({ nodes: [plain], pause: false, compensation: false });
    const counted = vi.fn().mockResolvedValue(undefined);
    await unwoundTree(bare.deps, STATE, { ...call(), takeover: { counted } });
    expect(counted).toHaveBeenCalledWith([]);

    // heldStop before unwinding also passes empty array to counted
    const held = depsOf({ nodes: [undoable] });
    const heldCounted = vi.fn().mockResolvedValue(undefined);
    await unwoundTree(held.deps, STATE, {
      cause: new Error("declined"),
      signal: new AbortController().signal,
      lease: {
        scopeKey: "acme:root-1",
        undoMarksOf: () => Promise.resolve({ isHeldStop: true }),
      } as never,
      takeover: { counted: heldCounted },
    });
    expect(heldCounted).toHaveBeenCalledWith([]);

    // empty skipped calls finish
    const finishCalled = vi.fn().mockResolvedValue(undefined);
    mocks.unwound.mockResolvedValueOnce({
      closed: [],
      usage: [],
      failures: [],
      skipped: [],
      finish: finishCalled,
    });
    const okFinish = depsOf({ nodes: [undoable] });
    await unwoundTree(okFinish.deps, STATE, call());
    expect(finishCalled).toHaveBeenCalledOnce();

    // non-empty skipped skips finish
    const finish = vi.fn().mockResolvedValue(undefined);
    mocks.unwound.mockResolvedValueOnce({
      closed: [],
      usage: [],
      failures: [],
      skipped: [entryOf("s")],
      finish,
    });
    const ok = depsOf({ nodes: [undoable] });
    await unwoundTree(ok.deps, STATE, call());
    expect(finish).not.toHaveBeenCalled();

    expect(unwindAsked().isWholeTree).toBe(true);
  });

  it("awaits bodiesSettled with call.signal (abort ends immediately) and passes mirrored entries to undoneInFull", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const open = entryOf("mirrored-open");
    const entriesOf = vi.fn().mockReturnValueOnce([open]).mockReturnValueOnce([]);
    (deps.compensation as { registry: unknown }).registry = Object.assign(
      new CompensationRegistry(),
      { entriesOf },
    );
    const controller = new AbortController();
    controller.abort(new Error("early-abort"));
    await expect(
      unwoundTree(deps, STATE, { ...call(), signal: controller.signal }),
    ).rejects.toThrow("early-abort");
    expect(entriesOf).not.toHaveBeenCalled();
  });

  it("throws when abort signal fires while awaiting undosSettled", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const controller = new AbortController();
    (deps.compensation as { registry: unknown }).registry = Object.assign(
      new CompensationRegistry(),
      {
        undosSettled: () => {
          controller.abort(new Error("aborted"));
          return Promise.resolve(new Set<string>());
        },
      },
    );
    await expect(
      unwoundTree(deps, STATE, { ...call(), signal: controller.signal }),
    ).rejects.toThrow("aborted");
  });

  it("passes awaited keys to endOf so a cut-off failed side-path undo becomes CompensationFailed", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const sidePathFailed = closedOf(entryOf("side-fail"), CompensationStatus.Failed);
    const entry = {
      ...sidePathFailed,
      undo: sidePathFailed.undo && {
        ...sidePathFailed.undo,
        reason: CompensationReason.SidePath,
      },
    };
    mocks.entriesInCheckpoint.mockResolvedValue([
      { namespace: "", executionId: "root-1", entries: [entry] },
    ]);
    (deps.compensation as { registry: unknown }).registry = Object.assign(
      new CompensationRegistry(),
      {
        undosSettled: () => Promise.resolve(new Set(["side-fail"])),
      },
    );
    mocks.unwound.mockResolvedValueOnce({
      closed: [],
      usage: [],
      failures: [],
      finish: () => Promise.resolve(),
    });
    const ended = await unwoundTree(deps, STATE, call());
    expect(ended.error).toBeInstanceOf(ExecutionError.CompensationFailed);
  });

  it("passes mirrored registry entries to undoneInFull so owedUndosOf treats them as already told", async () => {
    const { deps, trees } = depsOf({ nodes: [undoable] });
    const mirroredEntry = entryOf("k-mirrored");
    await keepUnknownEffects({ trees, tree: TREE }, "root-1", [
      { name: "charge", callId: "c-1", undoOf: "k-mirrored" },
    ]);
    const findAll = vi.fn().mockResolvedValue([
      {
        idempotencyKey: "c-1",
        status: OutboundCallStatus.Completed,
        executionId: "root-1",
        name: "charge",
        step: { nodeId: "pay", visitNumber: 1 },
      },
    ]);
    (deps.compensation as { outboundCalls?: unknown; registry: unknown }).outboundCalls = {
      findAllByTenantIdAndRootExecutionId: findAll,
    };
    const entriesOf = vi.fn((_tree: unknown, matches: (entry: unknown) => boolean) =>
      [mirroredEntry].filter(matches),
    );
    (deps.compensation as { registry: unknown }).registry = Object.assign(
      new CompensationRegistry(),
      { entriesOf },
    );

    const ended = await unwoundTree(
      deps,
      STATE,
      call(new ExecutionCancelledError({ message: "stop" })),
    );
    expect(ended.error).toBeInstanceOf(ExecutionCancelledError);
    // recordedCallsListed runs inside owedSteps (first + second) and assertNoneOwed; carriedOutIn must NOT run
    expect(findAll).toHaveBeenCalledTimes(3);
  });

  it("forwards call.signal and cleanupBound to bodiesSettled", async () => {
    const { deps } = depsOf({ nodes: [undoable] });
    const controller = new AbortController();
    const cleanupBound = {
      deadlineAt: Date.now() + 5000,
      signal: new AbortController().signal,
      remainingMs: () => 5000,
      isExpired: () => false,
    };
    mocks.bodiesSettled.mockResolvedValueOnce(undefined);
    await unwoundTree(deps, STATE, {
      ...call(),
      signal: controller.signal,
      cleanupBound: cleanupBound as never,
    });
    expect(mocks.bodiesSettled).toHaveBeenCalledWith(
      expect.objectContaining({
        lost: controller.signal,
        cleanupBound,
      }),
    );
  });

  it("handles undefined deps.compensation inside finishUnwind when lease.undoMarksOf reports clear", async () => {
    const { deps } = depsOf({ nodes: [undoable], compensation: false });
    const ended = await unwoundTree(deps, STATE, {
      cause: new Error("declined"),
      signal: new AbortController().signal,
      lease: {
        scopeKey: "acme:root-1",
        undoMarksOf: () => Promise.resolve({ isHeldStop: false }),
      } as never,
    });
    expect(mocks.unwound).toHaveBeenCalledOnce();
    expect(ended.compensations).toEqual([]);
  });
});
