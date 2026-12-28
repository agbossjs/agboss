/** #1763 — what an instance alone knows of a tree's undo is kept at every hold, and the newest word on each entry is read. */
import { describe, expect, it, vi } from "vitest";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import {
  entriesNotKept,
  keptEntries,
  tellNotKept,
} from "../../src/app/compensation/kept-entries.js";
import { asFixture } from "../helpers/as-fixture.js";
import { childEffectsKept } from "../../src/app/remote/child-effects-kept.js";
import { ComponentKind } from "../../src/flow/runtime/records.js";
import { lossKept } from "../../src/app/remote/child-losses.js";
import { heldChildTree, thrownPassOf } from "../../src/app/remote/queued-child-failure.js";
import { settledChildren } from "../../src/app/remote/settled-children.js";
import { CheckpointUnsealError, UnsealReason } from "../../src/core/unseal-error.js";
import { CompensationEntryStatus, type CompensationEntry } from "../../src/flow/compensation.js";
import { entriesInCheckpoint } from "../../src/flow/runtime/compensation/checkpoint-entries.js";
import { unknownEffectsOf } from "../../src/flow/runtime/compensation/unknown-effects.js";
import { ExecutionRecordStatus } from "../../src/infrastructure/execution-record.repository.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { CompensationRegistry } from "../../src/flow/runtime/compensation/registry.js";
import { SqliteCheckpointSaver } from "../../src/infrastructure/sqlite/sqlite-checkpoint-saver.js";
import { emptyCheckpoint } from "../../src/langchain-adapter/index.js";
import { runConfig } from "../../src/run/paused.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { seconds } from "../../src/units/index.js";
import { connectionTo, temporarySqlitePath } from "../infrastructure/contracts/store-kinds.js";

const ROOT = "root-1";
const STATE = { tenantId: "acme", runId: ROOT, threadId: "t-1", startedVersion: "1" };
/** A node whose action declares its undo. */
const UNDOABLE = {
  declaration: { kind: ComponentKind.Action, options: { compensateWith: Date } },
};
const TREE = { tenantId: "acme", rootExecutionId: ROOT };
const { Open, Closed } = CompensationEntryStatus;

const entryOf = (key: string, status: CompensationEntryStatus, sequence: number) =>
  ({ key, status, sequence, executionId: ROOT, action: `${key}-action` }) as CompensationEntry;

async function setup() {
  const saver = new SqliteCheckpointSaver(connectionTo(temporarySqlitePath()));
  const config = runConfig(ROOT, "acme");
  await saver.put(
    { configurable: { checkpoint_ns: "", ...config.configurable } },
    { ...emptyCheckpoint(), channel_values: { runId: ROOT, compensations: [] } },
    { source: "loop", step: 0, parents: {} },
  );
  const registry = new CompensationRegistry();
  const log = { error: vi.fn(), warn: vi.fn() };
  const deps = {
    compensation: { registry },
    pause: { checkpointer: saver },
    config: { version: "1" },
    build: { buildId: "b-1" },
    log,
  } as never;
  const kept = async () =>
    (await entriesInCheckpoint(saver, config, ROOT))
      .flatMap((each) => each.entries)
      .map(({ key, status }) => ({ key, status }));
  return { deps, kept, log, registry, saver };
}

describe("#1763: the entries kept for the undo a hold puts off", () => {
  it("held again at the same checkpoint: what is known since then is kept too, the newest status read", async () => {
    const { deps, kept, registry } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    await keptEntries(deps, STATE);
    registry.write(TREE, [entryOf("book", Closed, 1), entryOf("pay", Open, 2)]);
    await keptEntries(deps, STATE);
    expect(await kept()).toEqual([
      { key: "book", status: Closed },
      { key: "pay", status: Open },
    ]);
  });

  it("nothing new since the last hold: nothing is written", async () => {
    const { deps, registry, saver } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    await keptEntries(deps, STATE);
    const writes = vi.spyOn(saver, "putWrites");
    await keptEntries(deps, STATE);
    expect(writes).not.toHaveBeenCalled();
  });

  it("the lease lost: nothing is written, and only the actions still open are named", async () => {
    const { deps, kept, log, registry } = await setup();
    registry.write(TREE, [entryOf("book", Closed, 1), entryOf("pay", Open, 2)]);
    await keptEntries(deps, STATE, { renewNow: () => Promise.reject(new Error("lost")) });
    expect(await kept()).toEqual([]);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      "execution.undo-not-kept",
      expect.stringContaining("check pay-action by hand"),
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("uses sequential agboss-held-undo task ids, ignores unrelated pending writes, and handles missing tuple", async () => {
    const { deps, registry, saver } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    const putSpy = vi.spyOn(saver, "putWrites");
    const getTupleSpy = vi.spyOn(saver, "getTuple");

    getTupleSpy.mockResolvedValueOnce(undefined);
    await keptEntries(deps, STATE);
    expect(putSpy.mock.calls[0]?.[2]).toBe("agboss-held-undo-000000");

    putSpy.mockClear();
    getTupleSpy.mockResolvedValueOnce(
      asFixture<Awaited<ReturnType<typeof saver.getTuple>>>({
        config: {},
        checkpoint: emptyCheckpoint(),
        metadata: { source: "loop", step: 0, parents: {} },
        pendingWrites: [
          ["other-task", "c", "v"],
          ["agboss-held-undo-000000", "c", "v"],
        ],
      }),
    );
    registry.write(TREE, [entryOf("pay", Open, 2)]);
    await keptEntries(deps, STATE);
    expect(putSpy.mock.calls[0]?.[2]).toBe("agboss-held-undo-000001");
  });

  it("never re-opens a closed entry and writes each entry only to its holder's checkpoint", async () => {
    const { deps, registry, saver } = await setup();
    const config = runConfig(ROOT, "acme");
    await saver.put(
      { configurable: { checkpoint_ns: "child:1", ...config.configurable } },
      {
        ...emptyCheckpoint(),
        channel_values: {
          child: { rootExecutionId: ROOT, executionId: "child-1" },
          compensations: [],
        },
      },
      { source: "loop", step: 0, parents: {} },
    );
    registry.write(TREE, [entryOf("book", Closed, 1)]);
    await keptEntries(deps, STATE);
    const putSpy = vi.spyOn(saver, "putWrites");
    registry.write(TREE, [
      entryOf("book", Open, 1),
      { ...entryOf("child-pay", Open, 2), executionId: "child-1" },
    ]);
    await keptEntries(deps, STATE);
    expect(putSpy).toHaveBeenCalledTimes(1);
    expect(putSpy.mock.calls[0]?.[0].configurable?.checkpoint_ns).toBe("child:1");
  });

  it("tellNotKept stays quiet on empty list and separates multiple action names with comma-space", () => {
    const error = vi.fn();
    const log = asFixture<Pick<Parameters<typeof tellNotKept>[0], "log">["log"]>({ error });
    tellNotKept({ log }, STATE, [], "why");
    expect(error).not.toHaveBeenCalled();

    tellNotKept({ log }, STATE, [{ action: "pay" }, { action: "book" }], "no checkpoint");
    expect(error).toHaveBeenCalledExactlyOnceWith(
      "execution.undo-not-kept",
      expect.stringContaining("check pay, book by hand"),
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("handles erased refusal without retrying, retries transient errors once with setImmediate, and gives up after max retries", async () => {
    const { deps, log, registry } = await setup();
    registry.write(TREE, [entryOf("pay", Open, 1)]);

    const erased = new ExecutionError.Erased({});
    const erasedRes = await keptEntries(deps, STATE, { renewNow: () => Promise.reject(erased) });
    expect(erasedRes).toEqual([]);
    expect(log.warn).toHaveBeenCalledExactlyOnceWith(
      "execution.late-write-refused",
      `late compensation entries of execution ${ROOT} were refused because the tree is erased: nothing stored`,
      { executionId: ROOT, tenantId: "acme" },
    );
    expect(log.error).not.toHaveBeenCalled();

    // transient once then succeeds: awaits setImmediate on attempt 1 only
    const immSpy = vi.spyOn(globalThis, "setImmediate");
    const renewOnce = vi
      .fn<() => Promise<void>>()
      .mockRejectedValueOnce(new Error("transient"))
      .mockResolvedValueOnce(undefined);
    expect(await keptEntries(deps, STATE, { renewNow: renewOnce })).toEqual([]);
    expect(renewOnce).toHaveBeenCalledTimes(2);
    expect(immSpy).toHaveBeenCalledTimes(1);

    // transient on every attempt: retries LATE_WRITE_MAX_RETRIES + 1 = 4 times, setImmediate only on attempt 1
    immSpy.mockClear();
    const alwaysTransient = vi.fn(() => Promise.reject(new Error("still down")));
    const open = await keptEntries(deps, STATE, { renewNow: alwaysTransient });
    expect(open.map((entry) => entry.key)).toEqual(["pay"]);
    expect(alwaysTransient).toHaveBeenCalledTimes(4);
    expect(immSpy).toHaveBeenCalledTimes(1);

    // permanent error: no retry
    const permanent = vi.fn(() => Promise.reject(new TypeError("incompatible")));
    const permOpen = await keptEntries(deps, STATE, { renewNow: permanent });
    expect(permOpen.map((entry) => entry.key)).toEqual(["pay"]);
    expect(permanent).toHaveBeenCalledTimes(1);
    immSpy.mockRestore();
  });

  it("warns when an open entry has no checkpoint and guards missing compensation/pause/entries", async () => {
    const { deps, log, registry, saver } = await setup();
    const getSpy = vi.spyOn(saver, "getTuple");
    const listSpy = vi.spyOn(saver, "list");
    expect(await keptEntries(asFixture<Parameters<typeof keptEntries>[0]>({ log }), STATE)).toEqual(
      [],
    );
    expect(
      await keptEntries(
        asFixture<Parameters<typeof keptEntries>[0]>({ pause: { checkpointer: saver }, log }),
        STATE,
      ),
    ).toEqual([]);
    expect(
      await keptEntries(
        asFixture<Parameters<typeof keptEntries>[0]>({ compensation: { registry }, log }),
        STATE,
      ),
    ).toEqual([]);
    expect(await keptEntries(deps, STATE)).toEqual([]);
    expect(
      await entriesNotKept(asFixture<Parameters<typeof entriesNotKept>[0]>({ log }), STATE),
    ).toEqual([]);
    expect(
      await entriesNotKept(
        asFixture<Parameters<typeof entriesNotKept>[0]>({ pause: { checkpointer: saver }, log }),
        STATE,
      ),
    ).toEqual([]);
    expect(
      await entriesNotKept(
        asFixture<Parameters<typeof entriesNotKept>[0]>({ compensation: { registry }, log }),
        STATE,
      ),
    ).toEqual([]);
    expect(await entriesNotKept(deps, STATE)).toEqual([]);
    expect(getSpy).not.toHaveBeenCalled();
    expect(listSpy).not.toHaveBeenCalled();

    registry.write(TREE, [{ ...entryOf("orphan", Open, 1), executionId: "missing-exec" }]);
    expect(
      await keptEntries(
        asFixture<Parameters<typeof keptEntries>[0]>({ compensation: { registry }, log }),
        STATE,
      ),
    ).toEqual([]);
    expect(
      await entriesNotKept(
        asFixture<Parameters<typeof entriesNotKept>[0]>({ compensation: { registry }, log }),
        STATE,
      ),
    ).toEqual([]);
    const homeless = await keptEntries(deps, STATE);
    expect(homeless.map((entry) => entry.key)).toEqual(["orphan"]);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      "execution.undo-not-kept",
      expect.stringContaining("(its execution has no checkpoint)"),
      { executionId: ROOT, tenantId: "acme" },
    );

    registry.write(TREE, [entryOf("stored", Open, 2), entryOf("closed-missing", Closed, 3)]);
    await keptEntries(deps, STATE);
    const missing = await entriesNotKept(deps, STATE);
    expect(missing.map((entry) => entry.key)).toEqual(["orphan"]);
  });
});

describe("#1763, #1850: a worker whose child's pass threw", () => {
  it.each([
    ["the child still runs: the tree is held", false],
    ["its tree was cancelled: the tree's own undo raises the hold", true],
  ])("met a hold: keeps what it knows first; %s", async (_, isAborted) => {
    const { deps, kept, registry } = await setup();
    registry.write(TREE, [entryOf("book", Open, 1)]);
    const keptAtHold = vi.fn();
    const raiseFrameworkHold = vi.fn(async () => {
      keptAtHold(await kept());
      return { reason: "checkpoint-unreadable" };
    });
    const parts = { registry: { rootOf: () => ({ deps }) }, leases: { raiseFrameworkHold } };
    const claimed = {
      deps: { graph: { nodes: new Map([["book", UNDOABLE]]) } },
      row: { rootWorkflow: "root", tenantId: "acme", rootExecutionId: ROOT, executionId: ROOT },
      run: { threadId: "t-1" },
    };
    const signal = isAborted ? AbortSignal.abort() : new AbortController().signal;
    const lease = {
      renewNow: () => Promise.resolve(),
      signal: new AbortController().signal,
      scopeKey: "child",
    };
    const interruption = new AbortController().signal;
    await childEffectsKept({
      ...{ parts, claimed, rootDeps: deps, lease, signal, interruption },
    } as never);
    const isHeld = await heldChildTree(
      parts as never,
      new CheckpointUnsealError({ reason: UnsealReason.KeyLost }),
      signal,
      claimed as never,
    );
    const book = [{ key: "book", status: Open }];
    expect(isHeld).toBe(!isAborted);
    expect(await kept()).toEqual(book);
    expect(keptAtHold.mock.calls).toEqual(isAborted ? [] : [[book]]);
  });
});

describe("#1850: a child taken over from a lost worker", () => {
  const ROW = {
    ...{ tenantId: "acme", rootExecutionId: ROOT, executionId: "child-1" },
    ...{ rootWorkflow: "root", workflow: "paying-workflow", run: "{}" },
  };
  /** The parts of a worker that cannot read the child, after a worker of it was lost. */
  const afterLoss = async () => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const queue = { findAllByTenantIdAndRootExecutionId: () => Promise.resolve([ROW]) };
    const log = { error: vi.fn(), warn: vi.fn() };
    const parts = { ...{ trees, queue, log, serde: {} }, registry: { depsOf: () => undefined } };
    await lossKept(parts as never, ROW as never, false);
    const named = async () => (await unknownEffectsOf({ trees, tree: TREE })).effects;
    return { log, named, parts, trees };
  };

  it("cancelled: what could not be kept and what the lost one had under way are both named", async () => {
    const { deps, registry } = await setup();
    const { named, parts, trees } = await afterLoss();
    // of an execution the checkpoint does not know: there is no place to keep it
    registry.write(TREE, [{ ...entryOf("book", Open, 1), executionId: "child-2" }]);
    await childEffectsKept({
      ...{ parts, signal: AbortSignal.abort(), interruption: new AbortController().signal },
      claimed: {
        deps: { graph: { nodes: new Map([["book", UNDOABLE]]) } },
        ...{ row: ROW, run: { threadId: "t-1" } },
      },
      rootDeps: { ...(deps as object), compensation: { registry, trees } },
      lease: {
        renewNow: () => Promise.resolve(),
        ...{ signal: new AbortController().signal, scopeKey: "child" },
      },
    } as never);
    const settling = {
      ...parts,
      ...{ clock: new VirtualClock(), timeout: seconds(30) },
      leases: { pauseOf: () => Promise.resolve({}) },
      queue: {
        findAllByTenantIdAndRootExecutionId: () =>
          Promise.resolve([{ ...ROW, status: ExecutionRecordStatus.Failed }]),
      },
    };
    const both = [
      { name: "book-action", executionId: "child-2" },
      { name: "paying-workflow", executionId: "child-1" },
    ];
    expect(
      await settledChildren(settling as never, {
        ...{ tree: TREE, signal: new AbortController().signal },
      }),
    ).toEqual(both);
    expect(await named()).toEqual(both);
  });

  it("not readable here: the child fails, and what the lost one had under way is named and told", async () => {
    const { log, named, parts } = await afterLoss();
    const pass = await thrownPassOf(
      parts as never,
      {
        ...{ row: ROW, error: new Error("not a workflow of this application") },
        ...{ lease: {}, signal: new AbortController().signal },
      } as never,
    );
    expect(pass?.end.status).toBe(ExecutionRecordStatus.Failed);
    expect(await named()).toEqual([{ name: "paying-workflow", executionId: "child-1" }]);
    expect(log.error).toHaveBeenCalledExactlyOnceWith(
      "execution.undo-not-kept",
      expect.stringContaining("check what paying-workflow did by hand"),
      { executionId: ROOT, tenantId: "acme" },
    );
  });

  it("heldChildTree returns false when claimed or root is missing", async () => {
    const raiseFrameworkHold = vi.fn(() => Promise.resolve({ reason: "checkpoint-unreadable" }));
    const hold = new CheckpointUnsealError({ reason: UnsealReason.KeyLost });
    const signal = new AbortController().signal;
    const parts = { registry: { rootOf: () => undefined }, leases: { raiseFrameworkHold } };
    const claimed = {
      row: ROW,
      run: { threadId: "t-1" },
    };

    expect(await heldChildTree(parts as never, hold, signal, undefined)).toBe(false);
    expect(await heldChildTree(parts as never, hold, signal, claimed as never)).toBe(false);
    expect(raiseFrameworkHold).not.toHaveBeenCalled();
  });

  it("thrownPassOf skips childEffectsKept without rootDeps, skips namedUnread when claimed, returns undefined on aborted lease or hold", async () => {
    const { deps, registry } = await setup();
    const { log, parts, trees } = await afterLoss();
    const signal = new AbortController().signal;
    const claimed = {
      deps: { graph: { nodes: new Map([["pay", UNDOABLE]]) } },
      row: ROW,
      run: { threadId: "t-1" },
    };

    // claimed with rootDeps === undefined does NOT call namedUnread or childEffectsKept
    const passNoRootDeps = await thrownPassOf(
      parts as never,
      {
        row: ROW,
        error: new Error("plain boom"),
        signal,
        lease: { signal: new AbortController().signal },
        claimed,
        rootDeps: undefined,
      } as never,
    );
    expect(passNoRootDeps?.end.status).toBe(ExecutionRecordStatus.Failed);
    expect(log.error).not.toHaveBeenCalled();

    // lease.signal aborted after childEffectsKept returns undefined
    const abortedLease = new AbortController();
    abortedLease.abort();
    const passAborted = await thrownPassOf(
      { ...parts, interruption: signal } as never,
      {
        row: ROW,
        error: new Error("plain boom"),
        signal,
        lease: {
          renewNow: () => Promise.resolve(),
          signal: abortedLease.signal,
          scopeKey: "child",
        },
        claimed,
        rootDeps: { ...(deps as object), compensation: { registry, trees } },
      } as never,
    );
    expect(passAborted).toBeUndefined();

    // hold error with valid root raises hold and returns undefined
    const raiseFrameworkHold = vi.fn(() => Promise.resolve({ reason: "checkpoint-unreadable" }));
    const passHeld = await thrownPassOf(
      {
        ...parts,
        interruption: signal,
        registry: { rootOf: () => ({ deps }), depsOf: () => undefined },
        leases: { raiseFrameworkHold },
      } as never,
      {
        row: ROW,
        error: new CheckpointUnsealError({ reason: UnsealReason.KeyLost }),
        signal,
        lease: {
          renewNow: () => Promise.resolve(),
          signal: new AbortController().signal,
          scopeKey: "child",
        },
        claimed,
        rootDeps: { ...(deps as object), compensation: { registry, trees } },
      } as never,
    );
    expect(passHeld).toBeUndefined();
    expect(raiseFrameworkHold).toHaveBeenCalledOnce();
  });
});
