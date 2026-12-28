/**
 * #633 (unwind shard) — a child's own undo before its error reaches its parent (`unwoundChild`,
 * #340 Q2) on its own, its unwind scripted: its own entries of its checkpoint and its last state
 * through the marks, marked under its own key, its undo actions' frame its own — its place in the
 * tree and its parent's lease when it has them —, sealed, its spend to the budgets at once, and its
 * error wrapped in `ExecutionError.CompensationFailed` only when an undo failed.
 */
import { ExecutionError } from "../../../src/core/error-families/run-errors.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  COMPENSATION_TIMEOUT,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import { ExecutionCancelledError } from "../../../src/core/errors.js";
import {
  unwoundChild,
  type ChildUnwindSite,
} from "../../../src/flow/runtime/compensation/child-unwind.js";
import { UndoStoppedError } from "../../../src/flow/runtime/compensation/stopped-tree.js";
import { givenUpEnd } from "../../../src/flow/runtime/given-up.js";
import { asFixture } from "../../helpers/as-fixture.js";
import type { UnwindSite } from "../../../src/flow/runtime/compensation/unwind.js";
import {
  childUnwindingKeyOf,
  markUndone,
  unwindingOf,
} from "../../../src/flow/runtime/compensation/unwinding-marks.js";
import { recordToolCost } from "../../../src/finops/usage.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds, type Milliseconds } from "../../../src/units/index.js";
import type { RunnableConfig } from "../../../src/langchain-adapter/index.js";
import { closedOf, entryOf, TREE } from "./fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({
  unwound: vi.fn(),
  entriesInCheckpoint: vi.fn(),
  settledChildrenOf: vi.fn(),
}));
const CLOCK = new VirtualClock();

vi.mock("../../../src/flow/runtime/compensation/unwind.js", () => ({ unwound: mocks.unwound }));
vi.mock("../../../src/flow/runtime/compensation/checkpoint-entries.js", () => ({
  entriesInCheckpoint: mocks.entriesInCheckpoint,
}));
vi.mock("../../../src/flow/runtime/remote/children-settling.js", () => ({
  settledChildrenOf: mocks.settledChildrenOf,
  assertNoneUnknown: (unknown: readonly unknown[]) => {
    if (unknown.length > 0) throw new Error(`unknown:${String(unknown.length)}`);
  },
}));
vi.mock("../../../src/core/run-context.js", () => ({
  extractRunContext: () => ({ clock: CLOCK }),
}));
vi.mock("../../../src/flow/runtime/workflow-keys.js", () => ({
  joinKeysOf: () => ({ components: new Map() }),
}));

const USAGE = recordToolCost("release-room-action", 0.25);
const CHILD = "child-1";
const ofChild = (key: string, overrides: Partial<CompensationEntry> = {}) =>
  entryOf(key, { executionId: CHILD, ...overrides });

interface SiteOptions {
  readonly withParts?: boolean;
  readonly checkpointer?: boolean;
  readonly budgets?: boolean;
  readonly tree?: { parent: unknown; itemIndex: number };
  readonly lease?: unknown;
  readonly last?: readonly CompensationEntry[];
  readonly keys?: { readonly correlationKey: string; readonly fingerprintKeys: object };
}

/** The parts of a child's site its unwind reads: what the test fakes is left as `object` or `unknown`. */
interface ChildSiteRead {
  readonly deps: {
    readonly graph: object;
    readonly container: object;
    readonly observer: unknown;
    readonly stepEntries: unknown;
    readonly compensation:
      | { readonly timeout: Milliseconds; readonly registry: object; readonly trees: object }
      | undefined;
  };
  readonly workflow: { readonly name: string; readonly version: string };
  readonly executionId: string;
  readonly run: {
    readonly threadId: string;
    readonly ownerId?: string;
    readonly signal: AbortSignal;
    readonly tree?: unknown;
    readonly lease?: unknown;
    readonly correlationKey?: string | undefined;
    readonly fingerprintKeys?: object | undefined;
  };
  readonly parent: {
    readonly execution: {
      readonly executionId: string;
      readonly tenant: { readonly tenantId: string };
      readonly values: object;
    };
  };
  readonly config: RunnableConfig;
  readonly checkpointer: object | undefined;
  readonly budgets:
    | {
        readonly record: (usage: readonly unknown[]) => Promise<void>;
        readonly tallyForLedger: (usage: readonly unknown[]) => readonly unknown[];
      }
    | undefined;
  readonly last: readonly CompensationEntry[];
  readonly error: unknown;
}

function siteOf(options: SiteOptions = {}) {
  const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
  const record = vi.fn((_usage: readonly unknown[]) => Promise.resolve());
  const signal = new AbortController().signal;
  const read: ChildSiteRead = {
    deps: {
      graph: {},
      container: {},
      observer: undefined,
      stepEntries: undefined,
      compensation:
        options.withParts === false ? undefined : { timeout: seconds(7), registry: {}, trees },
    },
    workflow: { name: "child-workflow", version: "2.0.0" },
    executionId: CHILD,
    run: {
      threadId: "thread-1",
      ownerId: "alice",
      signal,
      ...(options.tree === undefined ? {} : { tree: options.tree }),
      ...(options.lease === undefined ? {} : { lease: options.lease }),
      ...(options.keys ?? {}),
    },
    parent: {
      execution: { executionId: "root-1", tenant: { tenantId: "acme" }, values: { v: 1 } },
    },
    config: {},
    checkpointer: options.checkpointer === false ? undefined : {},
    budgets:
      options.budgets === false
        ? undefined
        : { record, tallyForLedger: (usage: readonly unknown[]) => usage },
    last: options.last ?? [],
    error: new Error("child's own"),
  };
  const site = read as ChildUnwindSite;
  return { site, trees, record, signal };
}

const unwindAsked = (): UnwindSite => mocks.unwound.mock.calls[0]?.[0] as UnwindSite;

beforeEach(() => {
  vi.clearAllMocks();
  mocks.entriesInCheckpoint.mockResolvedValue([]);
  mocks.settledChildrenOf.mockResolvedValue([]);
  mocks.unwound.mockImplementation((site: UnwindSite) =>
    Promise.resolve({
      closed: site.known.map((entry) => closedOf(entry)),
      usage: [USAGE],
      failures: [],
      finish: () => Promise.resolve(),
    }),
  );
});

describe("#633: the child's entries and its mark", () => {
  it("its own of its checkpoint and its last state, through the marks; marked under its own key", async () => {
    const { site, trees } = siteOf({ last: [ofChild("last"), entryOf("parent's")] });
    await markUndone({ trees, tree: TREE }, closedOf(ofChild("done")));
    mocks.entriesInCheckpoint.mockResolvedValue([
      { namespace: "book:1", executionId: CHILD, entries: [ofChild("done"), entryOf("root's")] },
    ]);

    await unwoundChild(site, site.error);
    const unwind = unwindAsked();

    expect(unwind.known.map((entry) => [entry.key, entry.status])).toEqual([
      ["done", "closed"],
      ["last", "open"],
    ]);
    expect([unwind.covers(ofChild("x")), unwind.covers(entryOf("x"))]).toEqual([true, false]);
    expect([unwind.runs(ofChild("x") as never), unwind.runs(entryOf("x") as never)]).toEqual([
      true,
      false,
    ]);
    expect(await unwindingOf(trees, TREE, childUnwindingKeyOf(CHILD))).toMatchObject({
      cause: { message: "child's own" },
    });
  });

  it("#1281b: an entry its finished child moved up, read from that child's own checkpoint, is taken under its node", async () => {
    const { site } = siteOf();
    const moved = (key: string, overrides: Partial<CompensationEntry> = {}) =>
      entryOf(key, { executionId: "grandchild-1", heldBy: CHILD, ...overrides });
    mocks.entriesInCheckpoint.mockResolvedValue([
      { namespace: "book:1", executionId: CHILD, entries: [ofChild("own")] },
      {
        namespace: "book:1|pay#2:12",
        executionId: "grandchild-1",
        entries: [
          moved("paid"),
          moved("deeper", { childPath: ["bank"] }),
          moved("not moved", { heldBy: undefined }),
        ],
      },
      {
        namespace: "book:1|pay#3:12\nnext",
        executionId: "grandchild-2",
        entries: [moved("newline")],
      },
    ]);

    await unwoundChild(site, site.error);

    expect(unwindAsked().known.map((entry) => [entry.key, entry.childPath])).toEqual([
      ["own", undefined],
      ["paid", ["pay#2"]],
      ["deeper", ["pay#2", "bank"]],
      ["newline", ["pay#3:12\nnext"]],
    ]);
  });

  it("#1850: when alone and not a failed undo, covers grandchild entries not moved up; otherwise only its own", async () => {
    const grandchild = entryOf("gc", { executionId: "grandchild-1", heldBy: undefined });
    mocks.entriesInCheckpoint.mockResolvedValue([
      { namespace: "book:1", executionId: CHILD, entries: [ofChild("own")] },
      {
        namespace: "book:1|pay#2:12",
        executionId: "grandchild-1",
        child: { parentExecutionId: CHILD },
        entries: [grandchild],
      },
    ]);

    const alone = asFixture<ChildUnwindSite>({ ...siteOf().site, isAlone: true });
    await unwoundChild(alone, new Error("child failed"));
    expect(unwindAsked().known.map((entry) => entry.key)).toEqual(["own", "gc"]);

    mocks.unwound.mockClear();
    const notAlone = asFixture<ChildUnwindSite>({ ...siteOf().site, isAlone: false });
    await unwoundChild(notAlone, new Error("child failed"));
    expect(unwindAsked().known.map((entry) => entry.key)).toEqual(["own"]);

    mocks.unwound.mockClear();
    const failedUndo = new ExecutionError.CompensationFailed({
      failures: [],
      cause: new Error("undo failed"),
    });
    const aloneFailedUndo = asFixture<ChildUnwindSite>({
      ...siteOf().site,
      isAlone: true,
      error: failedUndo,
    });
    await unwoundChild(aloneFailedUndo, failedUndo);
    expect(unwindAsked().known.map((entry) => entry.key)).toEqual(["own"]);
  });

  it("#1850: waits for own in-process steps only when the child runs on its own lease, and stops if aborted", async () => {
    const closedWhere = vi.fn(() => Promise.resolve([]));
    const childLease = { leaseExecutionId: CHILD, signal: new AbortController().signal };
    const { site } = siteOf({ lease: childLease });
    const withSteps = asFixture<ChildUnwindSite>({
      ...site,
      deps: { ...site.deps, stepEntries: { visits: { closedWhere } } },
    });

    await unwoundChild(withSteps, site.error);
    expect(closedWhere).toHaveBeenCalledTimes(1);
    const call = asFixture<
      [unknown, (entry: { readonly executionId: string }) => boolean, AbortSignal]
    >(closedWhere.mock.calls[0]);
    expect(call[1]({ executionId: CHILD })).toBe(true);
    expect(call[1]({ executionId: "other" })).toBe(false);

    closedWhere.mockClear();
    const rootLease = { leaseExecutionId: "root-1", signal: new AbortController().signal };
    const onRoot = asFixture<ChildUnwindSite>({
      ...siteOf({ lease: rootLease }).site,
      deps: { ...site.deps, stepEntries: { visits: { closedWhere } } },
    });
    await unwoundChild(onRoot, site.error);
    expect(closedWhere).not.toHaveBeenCalled();

    const aborting = new AbortController();
    const abortReason = new Error("lease aborted");
    const abortedLease = { leaseExecutionId: CHILD, signal: aborting.signal };
    const abortSteps = vi.fn(() => {
      aborting.abort(abortReason);
      return Promise.resolve([]);
    });
    const abortedSite = asFixture<ChildUnwindSite>({
      ...siteOf({ lease: abortedLease }).site,
      deps: { ...site.deps, stepEntries: { visits: { closedWhere: abortSteps } } },
    });
    await expect(unwoundChild(abortedSite, site.error)).rejects.toBe(abortReason);
  });

  it("no checkpointer and no compensation parts: its last state only, the default bound", async () => {
    const { site } = siteOf({ checkpointer: false, withParts: false, last: [ofChild("last")] });

    await unwoundChild(site, site.error);

    expect(mocks.entriesInCheckpoint).not.toHaveBeenCalled();
    expect(unwindAsked().known.map((entry) => entry.key)).toEqual(["last"]);
    expect(unwindAsked().timeout).toBe(COMPENSATION_TIMEOUT);
  });
});

describe("#633: where the child's undo runs", () => {
  it("#1713: with no state of the child, its undo reads with no run facts (a sensitive context then refuses)", async () => {
    const { site } = siteOf({ keys: { correlationKey: "pii-key", fingerprintKeys: {} } });

    await unwoundChild(site, new Error("x"));

    expect(unwindAsked().undoSiteOf(ofChild("x")).run).toStrictEqual({});
  });

  it("#1713: with its state, the child's contexts, key and tokens", async () => {
    const { site } = siteOf({ keys: { correlationKey: "pii-key", fingerprintKeys: {} } });
    const contexts = { tag: "contexts" };
    const piiTokens = { "<email:1>": "a@b.c" };
    const state = { contexts, piiKey: "own-key", piiTokens };

    await unwoundChild({ ...site, state } as never, new Error("x"));

    expect(unwindAsked().undoSiteOf(ofChild("x")).run).toStrictEqual({
      contexts,
      piiKey: "own-key",
      piiTokens,
    });
  });

  it("#1713: a state with no key of its own: the run's correlation key", async () => {
    const { site } = siteOf({ keys: { correlationKey: "pii-key", fingerprintKeys: {} } });
    const state = { contexts: undefined, piiKey: undefined, piiTokens: undefined };

    await unwoundChild({ ...site, state } as never, new Error("x"));

    expect(unwindAsked().undoSiteOf(ofChild("x")).run).toStrictEqual({
      contexts: undefined,
      piiKey: "pii-key",
      piiTokens: undefined,
    });
  });

  it("its own facts — and its place in the tree and its parent's lease when it has them", async () => {
    const lease = { scopeKey: "acme:root-1" };
    const parent = { execution: {} };
    const { site, signal } = siteOf({ tree: { parent, itemIndex: 2 }, lease });

    await unwoundChild(site, new ExecutionCancelledError({ message: "fail-fast" }));
    const undo = unwindAsked().undoSiteOf(ofChild("x"));

    expect(undo.execution).toStrictEqual({
      executionId: CHILD,
      threadId: "thread-1",
      ownerId: "alice",
      signal,
      workflow: { name: "child-workflow", version: "2.0.0", startedVersion: "2.0.0" },
      tenant: { tenantId: "acme" },
      values: { v: 1 },
      parent,
      itemIndex: 2,
      lease,
    });
    expect(undo.reason).toBe(CompensationReason.ExecutionCancelled);
    expect([undo.timeout, undo.clock]).toEqual([seconds(7), CLOCK]);
    expect(unwindAsked().isSealing).toBe(true);
  });

  it("#825: the keys its business keys are made with — the handle's and the fingerprint's — when the run has them", async () => {
    const keys = { correlationKey: "pii-key", fingerprintKeys: { current: "k1", previous: "k0" } };
    const { site } = siteOf({ keys });

    await unwoundChild(site, site.error);
    const facts = unwindAsked().undoSiteOf(ofChild("x")).execution;

    expect(facts).toMatchObject(keys);
  });

  it("neither: none of them on its facts", async () => {
    const { site } = siteOf();

    await unwoundChild(site, site.error);
    const facts = unwindAsked().undoSiteOf(ofChild("x")).execution;

    expect(Object.keys(facts).sort()).toEqual(
      ["executionId", "ownerId", "signal", "tenant", "threadId", "values", "workflow"].sort(),
    );
  });
});

describe("#633: the child's undo's end", () => {
  it("its spend to the budgets at once; its error as it was", async () => {
    const { site, record } = siteOf();

    const ended = await unwoundChild(site, site.error);
    await unwindAsked().record([USAGE]);

    expect(record.mock.calls).toEqual([[[USAGE]], [[USAGE]]]);
    expect(ended.thrown).toBe(site.error);
  });

  it("no budgets: the spend goes nowhere, no error", async () => {
    const { site } = siteOf({ budgets: false });

    await expect(unwoundChild(site, site.error)).resolves.toMatchObject({ thrown: site.error });
  });

  it("an undo that failed: ExecutionError.CompensationFailed caused by the child's error", async () => {
    const { site } = siteOf();
    const failure = closedOf(ofChild("x"), CompensationStatus.Failed).undo;
    mocks.unwound.mockResolvedValue({
      closed: [],
      usage: [],
      failures: [failure],
      finish: () => Promise.resolve(),
    });

    const ended = await unwoundChild(site, site.error);

    expect(ended.thrown).toBeInstanceOf(ExecutionError.CompensationFailed);
    expect((ended.thrown as ExecutionError.CompensationFailed).cause).toBe(site.error);
  });

  it("an UndoStoppedError becomes the returned error with no closed entries; any other error rethrows", async () => {
    const { site } = siteOf();
    const stopped = new UndoStoppedError({ message: "stopped" });
    mocks.unwound.mockRejectedValueOnce(stopped);
    await expect(unwoundChild(site, site.error)).resolves.toStrictEqual({
      thrown: stopped,
      closed: [],
    });

    const boom = new Error("unexpected");
    mocks.unwound.mockRejectedValueOnce(boom);
    await expect(unwoundChild(site, site.error)).rejects.toBe(boom);
  });

  it("isWholeRoot reads deps.compensation.isCancelled and defaults to false; tally falls back to usage without budgets", async () => {
    const { site } = siteOf();
    const isCancelled = vi
      .fn<() => Promise<boolean>>()
      .mockResolvedValueOnce(true)
      .mockResolvedValueOnce(false);
    const withCancel = asFixture<ChildUnwindSite>({
      ...site,
      deps: { ...site.deps, compensation: { ...site.deps.compensation, isCancelled } },
    });
    await unwoundChild(withCancel, site.error);
    expect(await unwindAsked().isWholeRoot?.()).toBe(true);
    expect(await unwindAsked().isWholeRoot?.()).toBe(false);
    expect(isCancelled).toHaveBeenCalledTimes(2);

    mocks.unwound.mockClear();
    const compNoCancel = siteOf({ budgets: false }).site;
    await unwoundChild(compNoCancel, compNoCancel.error);
    expect(await unwindAsked().isWholeRoot?.()).toBe(false);

    mocks.unwound.mockClear();
    const noCancel = siteOf({ withParts: false, budgets: false }).site;
    await unwoundChild(noCancel, noCancel.error);
    expect(await unwindAsked().isWholeRoot?.()).toBe(false);
    expect(unwindAsked().tally([USAGE])).toStrictEqual([USAGE]);

    mocks.unwound.mockClear();
    const tallied = [recordToolCost("tallied", 9)];
    const withTally = asFixture<ChildUnwindSite>({
      ...site,
      budgets: { record: () => Promise.resolve(), tallyForLedger: () => tallied },
    });
    await unwoundChild(withTally, site.error);
    expect(unwindAsked().tally([USAGE])).toBe(tallied);
  });

  it("filters non-undo calls from unknown effects only when cancelled and not given up", async () => {
    const nonUndoCall = { action: "notify", executionId: CHILD, callId: "call-1" };
    mocks.settledChildrenOf.mockResolvedValue([nonUndoCall]);

    const plain = siteOf().site;
    await expect(unwoundChild(plain, new Error("boom"))).rejects.toThrow("unknown:1");

    const cancelError = new ExecutionCancelledError({ message: "cancelled" });
    const cancelledByError = asFixture<ChildUnwindSite>({ ...siteOf().site, error: cancelError });
    await expect(unwoundChild(cancelledByError, cancelError)).resolves.toMatchObject({
      thrown: cancelError,
    });

    const controller = new AbortController();
    controller.abort(new ExecutionCancelledError({ message: "signal cancelled" }));
    const cancelledBySignal = asFixture<ChildUnwindSite>({
      ...siteOf().site,
      config: { signal: controller.signal },
    });
    await expect(unwoundChild(cancelledBySignal, cancelledBySignal.error)).resolves.toMatchObject({
      thrown: cancelledBySignal.error,
    });

    const givenUpError = givenUpEnd(CHILD);
    const givenUp = asFixture<ChildUnwindSite>({
      ...siteOf().site,
      error: givenUpError,
      config: { signal: controller.signal },
    });
    await expect(unwoundChild(givenUp, givenUpError)).rejects.toThrow("unknown:1");
  });
});
