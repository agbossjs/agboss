/**
 * #633 (unwind shard) — one automatic unwind (`unwind.ts`) on its own, each undo scripted: entries
 * merged so an open one never reopens a closed one, the running bodies awaited up to the bound and
 * each one still running reported, every open entry it covers undone newest first — mirrored,
 * marked, its failure listed —, and a sealing unwind's late undo run at once, its spend recorded,
 * its failure reported; the seal lifted once the bodies returned and one bound more passed.
 */
import { beforeEach, describe, expect, it, vi } from "vitest";
import {
  CompensationEntryStatus,
  CompensationReason,
  CompensationStatus,
  type CompensationEntry,
} from "../../../src/flow/compensation.js";
import { CompensationRegistry } from "../../../src/flow/runtime/compensation/registry.js";
import {
  bodiesSettled,
  mergedEntries,
  unwound,
  type UnwindSite,
} from "../../../src/flow/runtime/compensation/unwind.js";
import { BeginUndoAnswer, UndoScope } from "../../../src/infrastructure/execution-undo.js";
import { UndoStoppedError } from "../../../src/flow/runtime/compensation/stopped-tree.js";
import { damagedCall } from "../../../src/app/hold-reason.js";
import type { CutUndoSpend, UndoSite } from "../../../src/flow/runtime/compensation/undo.js";
import { recordToolCost, type UsageRecord } from "../../../src/finops/usage.js";
import { InMemoryExecutionTreeRepository } from "../../../src/infrastructure/execution-tree.repository.js";
import { InMemoryDatabase } from "../../../src/infrastructure/in-memory-database.js";
import { unknownEffectsOf } from "../../../src/flow/runtime/compensation/unknown-effects.js";
import { VirtualClock } from "../../../src/testing/index.js";
import { seconds, type Milliseconds } from "../../../src/units/index.js";
import { closedOf, entryOf, TREE, undoOf } from "./fixtures/compensation-entries.js";

const mocks = vi.hoisted(() => ({ undone: vi.fn() }));

vi.mock("../../../src/flow/runtime/compensation/undo.js", () => ({ undone: mocks.undone }));

const USAGE = recordToolCost("release-room-action", 0.25);
const UNDO = { undoId: "a".repeat(64), scope: UndoScope.Part };
const REASON = CompensationReason.JoinFailed;
const flushed = () => new Promise((resolve) => setImmediate(resolve));

/** A clock that keeps the signal of every sleep. */
class RecordingClock extends VirtualClock {
  readonly signals: (AbortSignal | undefined)[] = [];

  override sleep(delay: Milliseconds, signal?: AbortSignal): Promise<void> {
    this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

function siteOf(overrides: Partial<UnwindSite> = {}) {
  const warn = vi.fn();
  const record = vi.fn((_usage: readonly unknown[]) => Promise.resolve());
  const registry = new CompensationRegistry();
  const site: UnwindSite = {
    tree: TREE,
    beginning: { undo: UNDO, lease: undefined, cause: undefined, reason: REASON },
    covers: () => true,
    runs: () => true,
    known: [],
    undoSiteOf: () => ({}) as never,
    parts: { timeout: seconds(15), registry, log: { warn } as never },
    stepEntries: undefined,
    clock: new VirtualClock(),
    timeout: seconds(15),
    isSealing: false,
    record,
    tally: (usage) => usage,
    ...overrides,
  };
  return { site, warn, record, registry };
}

beforeEach(() => {
  mocks.undone.mockReset();
  mocks.undone.mockImplementation((entry: CompensationEntry) =>
    Promise.resolve({ entry: closedOf(entry), record: undoOf(entry), usage: [USAGE] }),
  );
});

describe("#633: mergedEntries", () => {
  it("the later one wins — except that an open one never reopens a closed or committed one", () => {
    const committed = entryOf("b", { status: CompensationEntryStatus.Committed });
    const merged = mergedEntries(
      [entryOf("a"), closedOf(entryOf("b")), entryOf("c", { sequence: 1 })],
      [closedOf(entryOf("a")), entryOf("b"), entryOf("c", { sequence: 2 })],
      [committed],
    );

    expect(merged.map((entry) => [entry.key, entry.status, entry.sequence])).toEqual([
      ["a", CompensationEntryStatus.Closed, 1],
      ["b", CompensationEntryStatus.Committed, 1],
      ["c", CompensationEntryStatus.Open, 2],
    ]);
  });
});

describe("#633: the bodies an unwind awaits", () => {
  it("none tracked: nothing awaited", async () => {
    const { site } = siteOf();

    await expect(bodiesSettled(site)).resolves.toBeUndefined();
  });

  it("each body still running at the bound is reported with its execution and tenant; the bound's timer ended", async () => {
    const clock = new RecordingClock();
    const body = { executionId: "child-1", nodeId: "reserve-room-action" };
    const closedWhere = vi.fn(() => Promise.resolve([body]));
    const runs = () => true;
    const { site, warn } = siteOf({ clock, runs, stepEntries: { closedWhere } as never });

    await bodiesSettled(site);

    expect(closedWhere).toHaveBeenCalledWith(TREE, runs, expect.any(AbortSignal));
    expect(warn).toHaveBeenCalledWith(
      "compensation.step-still-running",
      "the undo of execution child-1 goes on while reserve-room-action still runs; it is undone when it returns",
      { executionId: "child-1", tenantId: "acme" },
    );
    expect(clock.signals.every((signal) => signal?.aborted === true)).toBe(true);
  });

  it("no parts: a body still running reported to no one", async () => {
    const closedWhere = () => Promise.resolve([{ executionId: "child-1", nodeId: "x" }]);
    const { site } = siteOf({ stepEntries: { closedWhere } as never, parts: undefined });

    await expect(bodiesSettled(site)).resolves.toBeUndefined();
  });

  it("no log: a body still running reported to no one", async () => {
    const closedWhere = () => Promise.resolve([{ executionId: "child-1", nodeId: "x" }]);
    const { site } = siteOf({
      stepEntries: { closedWhere } as never,
      parts: { timeout: seconds(15), registry: new CompensationRegistry() },
    });

    await expect(bodiesSettled(site)).resolves.toBeUndefined();
  });
});

describe("#633: the undos", () => {
  it("every open entry it covers, newest first: mirrored, marked, its spend kept, its failure listed", async () => {
    const onUndone = vi.fn((_entry: CompensationEntry) => Promise.resolve());
    const known = [
      entryOf("old", { sequence: 1 }),
      entryOf("new", { sequence: 2 }),
      entryOf("theirs", { sequence: 3, executionId: "other" }),
      closedOf(entryOf("done", { sequence: 4 })),
    ];
    mocks.undone.mockImplementation((entry: CompensationEntry) =>
      Promise.resolve({
        entry: closedOf(
          entry,
          entry.key === "old" ? CompensationStatus.Failed : CompensationStatus.Compensated,
        ),
        record: undoOf(
          entry,
          entry.key === "old" ? CompensationStatus.Failed : CompensationStatus.Compensated,
        ),
        usage: [USAGE],
      }),
    );
    const covers = (entry: CompensationEntry) => entry.executionId === "root-1";
    const { site, registry } = siteOf({ known, covers, onUndone });

    const done = await unwound(site);

    expect(done.closed.map((entry) => entry.key)).toEqual(["new", "old"]);
    expect(done.usage).toEqual([USAGE, USAGE]);
    expect(done.failures.map((failure) => failure.status)).toEqual([CompensationStatus.Failed]);
    expect(onUndone.mock.calls.map(([entry]) => entry.key)).toEqual(["new", "old"]);
    expect(registry.entriesOf(TREE, () => true).map((entry) => entry.status)).toEqual([
      CompensationEntryStatus.Closed,
      CompensationEntryStatus.Closed,
    ]);
  });

  it("the second one cut by a hold (#1872): what both spent is counted as it was made and in the ledger, the hold rises", async () => {
    const held = damagedCall(new Error("the row is damaged"));
    const cutUsage = recordToolCost("release-room-action", 0.5);
    mocks.undone
      // each is tallied as the undo's action reports it, by the tally its site was given (#1609)
      .mockImplementationOnce((entry: CompensationEntry, undoSite: UndoSite) => {
        const usage = undoSite.tally?.([USAGE]) ?? [];
        return Promise.resolve({ entry: closedOf(entry), record: undoOf(entry), usage });
      })
      .mockImplementationOnce(
        (_entry: unknown, undoSite: UndoSite, _asks: unknown, cut: CutUndoSpend) => {
          void cut(undoSite.tally?.([cutUsage]) ?? []);
          return Promise.reject(held);
        },
      );
    const tally = vi.fn((usage: readonly UsageRecord[]) => usage);
    const { site, record, warn } = siteOf({ known: [entryOf("a"), entryOf("b")], tally });

    await expect(unwound(site)).rejects.toBe(held);

    expect(tally.mock.calls).toEqual([[[USAGE]], [[cutUsage]]]);
    expect(record).toHaveBeenCalledExactlyOnceWith([USAGE, cutUsage]);
    expect(warn).not.toHaveBeenCalled();
  });

  it("a ledger that fails then: told in the log, the hold rises all the same", async () => {
    const held = damagedCall(new Error("the row is damaged"));
    mocks.undone.mockRejectedValueOnce(held);
    const record = vi.fn(() => Promise.reject(new Error("the ledger is down")));
    const { site, warn } = siteOf({ known: [entryOf("a")], record });

    await expect(unwound(site)).rejects.toBe(held);

    expect(warn).toHaveBeenCalledExactlyOnceWith(
      "compensation.spend-unrecorded",
      "what the undos of execution root-1 spent before they were cut is not in the ledger: the ledger is down",
      { executionId: "root-1", tenantId: "acme" },
    );
  });

  it("no parts and no marks: still undone", async () => {
    const { site } = siteOf({ known: [entryOf("a")], parts: undefined, onUndone: undefined });

    expect((await unwound(site)).closed.map((entry) => entry.key)).toEqual(["a"]);
  });

  it("an entry the registry mirrors while it undoes is undone too", async () => {
    const { site, registry } = siteOf({ known: [entryOf("first", { sequence: 1 })] });
    mocks.undone.mockImplementationOnce((entry: CompensationEntry) => {
      registry.write(TREE, [entryOf("late", { sequence: 2 })]);
      return Promise.resolve({ entry: closedOf(entry), record: undoOf(entry), usage: [] });
    });

    expect((await unwound(site)).closed.map((entry) => entry.key)).toEqual(["first", "late"]);
  });
});

describe("two unwinds that cover one entry", () => {
  /** An undo that ends when told, and how often one began. */
  function slowUndo() {
    const ends: (() => void)[] = [];
    mocks.undone.mockImplementation(
      (entry: CompensationEntry) =>
        new Promise((resolve) => {
          ends.push(() => {
            resolve({ entry: closedOf(entry), record: undoOf(entry), usage: [USAGE] });
          });
        }),
    );
    return { end: () => ends.shift()?.() };
  }

  it("the second one waits for the undo that runs, takes its answer once it is marked, and no spend of it", async () => {
    const { end } = slowUndo();
    let mark = (): void => undefined;
    const onUndone = () => new Promise<void>((resolve) => (mark = resolve));
    const { site } = siteOf({ known: [entryOf("a")], onUndone });
    const part = unwound(site);
    const whole = unwound({ ...site, isWholeTree: true });
    const isOver = vi.fn();
    void whole.then(isOver);
    await flushed();

    end();
    await flushed();
    expect(isOver).not.toHaveBeenCalled();
    mark();

    expect((await part).usage).toEqual([USAGE]);
    const done = await whole;
    expect(done.closed.map((entry) => entry.key)).toEqual(["a"]);
    expect(done.usage).toEqual([]);
    expect(mocks.undone).toHaveBeenCalledOnce();
  });

  it("an undo that holds: the second one ends held too, and the entry can be undone later", async () => {
    const held = new Error("held");
    mocks.undone.mockImplementationOnce(async () => {
      await flushed();
      throw held;
    });
    const { site } = siteOf({ known: [entryOf("a")] });

    const ends = await Promise.allSettled([unwound(site), unwound(site)]);

    expect(ends.map((end): unknown => end.status === "rejected" && end.reason)).toEqual([
      held,
      held,
    ]);
    expect(mocks.undone).toHaveBeenCalledOnce();
    expect((await unwound(site)).closed.map((entry) => entry.key)).toEqual(["a"]);
  });

  it("an entry the other one undid between two of its own is not undone again", async () => {
    const known = [entryOf("old", { sequence: 1 }), entryOf("new", { sequence: 2 })];
    const { site, registry } = siteOf({ known });
    mocks.undone.mockImplementationOnce((entry: CompensationEntry) => {
      registry.write(TREE, [closedOf(entryOf("old", { sequence: 1 }))]);
      return Promise.resolve({ entry: closedOf(entry), record: undoOf(entry), usage: [] });
    });

    expect((await unwound(site)).closed.map((entry) => entry.key)).toEqual(["new"]);
  });

  it("once the whole tree's undo ended, a part's undoes nothing; the tree's own still can", async () => {
    const pending = () => new Promise<void>(() => undefined);
    const closedWhere = vi.fn().mockResolvedValueOnce([]).mockImplementation(pending);
    const stepEntries = { closedWhere } as never;
    const { site, registry } = siteOf({ isWholeTree: true, isSealing: true, stepEntries });
    await unwound(site);
    registry.forget(TREE);
    const known = [entryOf("a")];
    const part = {
      ...site,
      known,
      isWholeTree: undefined,
      isSealing: false,
      stepEntries: undefined,
    };

    expect((await unwound(part)).closed).toEqual([]);
    expect(mocks.undone).not.toHaveBeenCalled();
    expect((await unwound({ ...part, isWholeTree: true })).closed).toHaveLength(1);
  });

  it("a child's own seal keeps no other unwind of the tree from undoing", () => {
    const { registry } = siteOf();
    registry.seal(TREE, () => true, vi.fn());

    expect(registry.isUnwound(TREE)).toBe(false);
  });
});

describe("#633: a sealing unwind", () => {
  /** A sealing site whose bodies return when told. */
  function sealing(overrides: Partial<UnwindSite> = {}) {
    let returned = (): void => undefined;
    const closedWhere = vi
      .fn()
      .mockResolvedValueOnce([])
      .mockImplementation(
        () =>
          new Promise<readonly never[]>((resolve) => {
            returned = () => {
              resolve([]);
            };
          }),
      );
    let left = (): void => undefined;
    const visitsClosed = () => new Promise<void>((resolve) => (left = resolve));
    const clock = new VirtualClock();
    const parts = siteOf({
      isSealing: true,
      clock,
      stepEntries: { closedWhere, visits: { closedWhere: visitsClosed } } as never,
      ...overrides,
    });
    return {
      ...parts,
      clock,
      returned: () => {
        returned();
      },
      left: () => {
        left();
      },
    };
  }

  it("a late entry undone at once, its spend recorded", async () => {
    const { site, registry, record } = sealing();
    await unwound(site);

    registry.write(TREE, [entryOf("late")]);
    await flushed();

    expect(mocks.undone).toHaveBeenCalledOnce();
    expect(record).toHaveBeenCalledWith([USAGE]);
  });

  it("a late undo that failed or did not run: reported, there is no one to fail", async () => {
    const { site, registry, warn } = sealing();
    await unwound(site);
    mocks.undone
      .mockResolvedValueOnce({
        entry: closedOf(entryOf("a"), CompensationStatus.Failed),
        record: { ...undoOf(entryOf("a")), error: { message: "desk down" } },
        usage: [],
      })
      .mockRejectedValueOnce(new Error("no frame"));

    registry.write(TREE, [entryOf("a", { action: "reserve-room-action" })]);
    registry.write(TREE, [entryOf("b")]);
    await flushed();

    // each late undo runs on its own: in no set order
    expect([...warn.mock.calls].sort((a, b) => String(a[1]).localeCompare(String(b[1])))).toEqual([
      [
        "compensation.late-undo-failed",
        "the late undo of reserve-room-action by release-room-action failed: desk down",
        { executionId: "root-1", tenantId: "acme" },
      ],
      [
        "compensation.late-undo-failed",
        "the late undo of reserve-room-action did not run: no frame",
        { executionId: "root-1", tenantId: "acme" },
      ],
    ]);
  });

  it("a late undo that succeeded: nothing reported", async () => {
    const { site, registry, warn } = sealing();
    await unwound(site);

    registry.write(TREE, [entryOf("late")]);
    await flushed();

    expect(mocks.undone).toHaveBeenCalledOnce();
    expect(warn).not.toHaveBeenCalled();
  });

  it("a late undo that failed with no log: reported to no one", async () => {
    const parts = { timeout: seconds(15), registry: new CompensationRegistry() };
    const { site } = sealing({ parts });
    await unwound(site);
    mocks.undone.mockRejectedValueOnce(new Error("no frame"));

    parts.registry.write(TREE, [entryOf("late")]);
    await flushed();

    expect(mocks.undone).toHaveBeenCalledOnce();
  });

  it("lifted once the bodies returned, the visits left and one bound more passed — not before", async () => {
    const { site, registry, clock, returned, left } = sealing();
    await unwound(site);

    returned();
    await flushed();
    await clock.advance(seconds(20));
    left();
    await flushed();
    await clock.advance(seconds(14));
    registry.write(TREE, [entryOf("still-sealed")]);
    await clock.advance(seconds(1));
    await flushed();
    registry.write(TREE, [entryOf("after")]);

    expect(mocks.undone.mock.calls.map(([entry]) => (entry as CompensationEntry).key)).toEqual([
      "still-sealed",
    ]);
    expect(registry.entriesOf(TREE, () => true).map((entry) => entry.key)).toEqual(["after"]);
  });

  it.each([
    ["not a sealing unwind", { isSealing: false }],
    ["no parts", { parts: undefined }],
    ["no step entries", { stepEntries: undefined }],
  ])("%s: no seal", async (_case, overrides) => {
    const { site, registry } = sealing(overrides);
    await unwound(site);

    registry.write(TREE, [entryOf("late")]);
    await flushed();

    expect(mocks.undone).not.toHaveBeenCalled();
  });
});

describe("money-join #1: nothing put aside may vanish on any exit of unwound()", () => {
  const MIXED = {
    left: { own: ["own-pay"], others: [{ name: "shared-pay", executionId: "b-1" }] },
  };
  const skippedRecordOf = (entry: CompensationEntry, reason: string) => ({
    ...undoOf(entry),
    status: CompensationStatus.Failed,
    error: {
      name: "HoldUndoBlocked",
      code: "execution.hold-undo-blocked",
      lineage: ["execution.hold-undo-blocked"],
      message: `${entry.action}: ${reason}`,
    },
  });

  const makeSite = (overrides: Partial<UnwindSite> = {}) => {
    const trees = new InMemoryExecutionTreeRepository(new InMemoryDatabase());
    const base = siteOf({
      parts: {
        timeout: seconds(15),
        registry: new CompensationRegistry(),
        log: { warn: vi.fn() } as never,
        trees,
      },
      skippedRecordOf,
      ...overrides,
    });
    return { ...base, trees };
  };

  it("covers every exit: stop with mixed+unreached+late, stop throw, afterLoop throws, runEntry throw, normal mixed hold, isStopped", async () => {
    const mixed = entryOf("mixed", { sequence: 3, action: "mixed-action" });
    const clean = entryOf("clean", { sequence: 1, action: "clean-action" });
    const late = entryOf("late", { sequence: 2, action: "late-action" });
    const mixedAsLeft = () => Promise.resolve(MIXED);

    // 1. isStopped before loop
    mocks.undone.mockReset();
    const stoppedBefore = makeSite({ known: [mixed], isStopped: true });
    // stop-keeps-finished rule adds finish() to Unwound
    expect(await unwound(stoppedBefore.site)).toMatchObject({
      closed: [],
      usage: [],
      failures: [],
    });
    expect(mocks.undone).not.toHaveBeenCalled();

    // 2. stopReasonBeforeUndo returns a reason after acc.mixed has an entry, with unreached + late entry
    mocks.undone.mockReset().mockImplementationOnce(mixedAsLeft);
    let stopCalls = 0;
    const stopExit = makeSite({
      known: [mixed, clean],
      stopReasonBeforeUndo: () => {
        stopCalls += 1;
        return Promise.resolve(stopCalls === 1 ? undefined : "stopped");
      },
      afterLoop: () => Promise.resolve([late]),
    });
    const stopResult = await unwound(stopExit.site);
    expect(mocks.undone).toHaveBeenCalledTimes(1);
    expect(stopResult.skipped?.map((r) => r.error?.message)).toEqual([
      "mixed-action: stopped",
      "late-action: stopped",
      "clean-action: stopped",
    ]);
    expect((await unknownEffectsOf({ trees: stopExit.trees, tree: TREE })).effects).toMatchObject([
      {
        name: "mixed-action",
        mixed: { own: ["own-pay"], others: [{ name: "shared-pay", executionId: "b-1" }] },
      },
    ]);

    // 3. stopReasonBeforeUndo throws after acc.mixed has an entry
    mocks.undone.mockReset().mockImplementationOnce(mixedAsLeft);
    let stopThrowCalls = 0;
    const stopThrow = makeSite({
      known: [mixed, clean],
      stopReasonBeforeUndo: () => {
        stopThrowCalls += 1;
        return stopThrowCalls === 1
          ? Promise.resolve(undefined)
          : Promise.reject(new Error("stop-read-boom"));
      },
    });
    await expect(unwound(stopThrow.site)).rejects.toThrow("stop-read-boom");
    expect((await unknownEffectsOf({ trees: stopThrow.trees, tree: TREE })).effects).toMatchObject([
      { name: "mixed-action" },
    ]);

    // 4. afterLoop throws when open.length === 0 after acc.mixed has an entry
    mocks.undone.mockReset().mockImplementationOnce(mixedAsLeft);
    const afterEmpty = makeSite({
      known: [mixed],
      afterLoop: () => Promise.reject(new Error("after-empty-boom")),
    });
    await expect(unwound(afterEmpty.site)).rejects.toThrow("after-empty-boom");
    expect((await unknownEffectsOf({ trees: afterEmpty.trees, tree: TREE })).effects).toMatchObject(
      [{ name: "mixed-action" }],
    );

    // 5. afterLoop throws inside the stop branch after acc.mixed has an entry
    mocks.undone.mockReset().mockImplementationOnce(mixedAsLeft);
    let stopAfterCalls = 0;
    const afterStop = makeSite({
      known: [mixed, clean],
      stopReasonBeforeUndo: () => {
        stopAfterCalls += 1;
        return Promise.resolve(stopAfterCalls === 1 ? undefined : "stopped");
      },
      afterLoop: () => Promise.reject(new Error("after-stop-boom")),
    });
    await expect(unwound(afterStop.site)).rejects.toThrow("after-stop-boom");
    expect((await unknownEffectsOf({ trees: afterStop.trees, tree: TREE })).effects).toMatchObject([
      { name: "mixed-action" },
    ]);

    // 6. runEntry throws after acc.mixed has an entry
    mocks.undone
      .mockReset()
      .mockImplementationOnce(mixedAsLeft)
      .mockRejectedValueOnce(new Error("run-boom"));
    const runThrow = makeSite({ known: [mixed, clean] });
    await expect(unwound(runThrow.site)).rejects.toThrow("run-boom");
    expect((await unknownEffectsOf({ trees: runThrow.trees, tree: TREE })).effects).toMatchObject([
      { name: "mixed-action" },
    ]);

    // 7. normal exit with acc.mixed holds the tree
    mocks.undone.mockReset().mockImplementationOnce(mixedAsLeft);
    const normalMixed = makeSite({ known: [mixed] });
    await expect(unwound(normalMixed.site)).rejects.toMatchObject({
      name: "EffectOutcomeUnknownError",
    });
    expect(
      (await unknownEffectsOf({ trees: normalMixed.trees, tree: TREE })).effects,
    ).toMatchObject([{ name: "mixed-action" }]);

    // 8. keepMixed throwing in the stopReasonBeforeUndo branch is called once and never swallowed
    mocks.undone.mockReset().mockImplementationOnce(mixedAsLeft);
    let stopKeepCalls = 0;
    const keepThrow = makeSite({
      known: [mixed, clean],
      stopReasonBeforeUndo: () => {
        stopKeepCalls += 1;
        return Promise.resolve(stopKeepCalls === 1 ? undefined : "stopped");
      },
    });
    const saveSpy = vi
      .spyOn(keepThrow.trees, "saveIfAbsentInTree")
      .mockRejectedValue(new Error("keep-mixed-boom"));
    await expect(unwound(keepThrow.site)).rejects.toThrow("keep-mixed-boom");
    expect(saveSpy).toHaveBeenCalledTimes(1);
    saveSpy.mockRestore();
  });
});

describe("an unwind begins on the tree's fence row", () => {
  /** A lease whose row answers `answer`, and the order of what happens. */
  function rowOf(answer: BeginUndoAnswer) {
    const steps: string[] = [];
    const lease = {
      leaseExecutionId: TREE.rootExecutionId,
      enterStep: () => Promise.resolve(() => undefined),
      beginUndo: () => {
        steps.push("begin");
        return Promise.resolve(answer);
      },
      finishUndo: () => {
        steps.push("finish");
        return Promise.resolve();
      },
    } as never;
    const saved: unknown[] = [];
    const trees = {
      saveIfAbsentInTree: (_tree: unknown, key: string, value: unknown) => {
        steps.push("mark");
        saved.push({ key, value });
        return Promise.resolve(true);
      },
    } as never;
    mocks.undone.mockImplementation((entry: CompensationEntry) => {
      steps.push(`undo ${entry.key}`);
      return Promise.resolve({ entry: closedOf(entry), record: undoOf(entry), usage: [] });
    });
    const parts = { timeout: seconds(15), registry: new CompensationRegistry(), trees };
    const beginning = { undo: UNDO, lease, cause: new Error("failed"), reason: REASON };
    return { steps, saved, overrides: { beginning, parts } };
  }

  it("what it covers is kept first, then the row, then the undos, then its end", async () => {
    const { steps, saved, overrides } = rowOf(BeginUndoAnswer.Begun);
    const { site } = siteOf({ ...overrides, known: [entryOf("a")] });

    const done = await unwound(site);
    await done.finish();

    expect(steps).toEqual(["mark", "begin", "undo a", "finish"]);
    expect(saved).toMatchObject([
      { key: `@agboss/undo/${UNDO.undoId}`, value: { entries: ["a"], reason: REASON } },
    ]);
  });

  it("a stop accepted first: rejected as stopped, nothing undone", async () => {
    const { steps, overrides } = rowOf(BeginUndoAnswer.Stopped);
    const { site } = siteOf({ ...overrides, known: [entryOf("a")] });

    await expect(unwound(site)).rejects.toBeInstanceOf(UndoStoppedError);

    expect(steps).toEqual(["mark", "begin"]);
  });

  it("nothing open: the row is not asked", async () => {
    const { steps, overrides } = rowOf(BeginUndoAnswer.Begun);
    const { site } = siteOf(overrides);

    await (await unwound(site)).finish();

    expect(steps).toEqual([]);
  });
});
