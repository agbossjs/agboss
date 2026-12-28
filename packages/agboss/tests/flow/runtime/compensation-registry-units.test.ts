/**
 * #633 (undo shard) — the instance's mirror of undoable actions (`CompensationRegistry`) on its
 * own: trees kept apart, an entry read through the caller's filter, a seal that catches only open
 * entries it covers, and a lift that frees what it sealed — never another unwind's seal.
 */
import { describe, expect, it, vi } from "vitest";
import { CompensationEntryStatus } from "../../../src/flow/compensation.js";
import {
  CompensationRegistry,
  type UndoEnd,
} from "../../../src/flow/runtime/compensation/registry.js";
import { asFixture } from "../../helpers/as-fixture.js";
import { closedOf, entryOf, TREE } from "./fixtures/compensation-entries.js";

const OTHER_TREE = { tenantId: "acme", rootExecutionId: "root-2" };
const all = () => true;

describe("#633: the registry's trees and reads", () => {
  it("two trees keep their own entries; a read keeps only what its filter matches", () => {
    const registry = new CompensationRegistry();
    registry.write(TREE, [entryOf("a"), entryOf("b", { executionId: "child-1" })]);
    registry.write(OTHER_TREE, [entryOf("c")]);

    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["a", "b"]);
    expect(registry.entriesOf(OTHER_TREE, all).map((entry) => entry.key)).toEqual(["c"]);
    const ofChild = registry.entriesOf(TREE, (entry) => entry.executionId === "child-1");
    expect(ofChild.map((entry) => entry.key)).toEqual(["b"]);
  });

  it("reopen restores known entries without consulting seals, and ignores untracked trees", () => {
    const registry = new CompensationRegistry();
    const reopened = entryOf("a");
    registry.write(TREE, [closedOf(reopened)]);
    const late = vi.fn();
    registry.seal(TREE, all, late);

    registry.reopen(TREE, [reopened]);
    registry.reopen(OTHER_TREE, [entryOf("ignored")]);

    expect(late).not.toHaveBeenCalled();
    expect(registry.entriesOf(TREE, all)).toEqual([reopened]);
    expect(registry.entriesOf(OTHER_TREE, all)).toEqual([]);
  });
});

describe("the undos that run now", () => {
  it("settled only once none of the tree's runs, one begun meanwhile too; a rejected one counts as over", async () => {
    const registry = new CompensationRegistry();
    const fails: (() => void)[] = [];
    const undo = () =>
      new Promise<never>((_resolve, reject) => {
        fails.push(() => {
          reject(new Error("held"));
        });
      });
    const first = registry
      .undoOnce(TREE, "a", undo)
      .catch(() => registry.undoOnce(TREE, "b", undo));
    const other = registry.undoOnce(OTHER_TREE, "a", undo);
    const isSettled = vi.fn((awaited: ReadonlySet<string>) => [...awaited]);
    const settled = registry.undosSettled(TREE).then(isSettled);
    const flushed = () => new Promise((resolve) => setImmediate(resolve));

    fails[0]?.();
    await flushed();
    expect(isSettled).not.toHaveBeenCalled();
    fails[2]?.();

    await expect(first).rejects.toThrow("held");
    // told by entry: the ones of this tree, the later one too
    await expect(settled).resolves.toEqual(["a", "b"]);
    fails[1]?.();
    await expect(other).rejects.toThrow("held");
  });

  it("none runs: settled at once", async () => {
    await expect(new CompensationRegistry().undosSettled(TREE)).resolves.toEqual(new Set());
  });

  it("keeps the tree's running undos map until the last concurrent undo finishes", async () => {
    const registry = new CompensationRegistry();
    const entry = entryOf("a");
    const finishes: (() => void)[] = [];
    const undo = () =>
      new Promise<UndoEnd>((resolve) => {
        finishes.push(() => {
          resolve(asFixture<UndoEnd>({ entry, usage: [] }));
        });
      });

    const first = registry.undoOnce(TREE, "a", undo);
    const second = registry.undoOnce(TREE, "b", undo);
    const flushed = () => new Promise((resolve) => setImmediate(resolve));

    finishes[0]?.();
    await first;
    await flushed();

    const isSettled = vi.fn((awaited: ReadonlySet<string>) => [...awaited]);
    const settled = registry.undosSettled(TREE).then(isSettled);
    await flushed();
    expect(isSettled).not.toHaveBeenCalled();

    finishes[1]?.();
    await second;
    await expect(settled).resolves.toEqual(["b"]);
  });
});

describe("#633: seals", () => {
  it("a sealed tree hands a new open entry it covers to the seal, keeps a closed one", () => {
    const registry = new CompensationRegistry();
    const late = vi.fn();
    registry.seal(TREE, all, late);

    registry.write(TREE, [entryOf("late"), closedOf(entryOf("done"))]);

    expect(late.mock.calls.map(([entry]) => (entry as { key: string }).key)).toEqual(["late"]);
    expect(registry.entriesOf(TREE, all).map((entry) => entry.status)).toEqual([
      CompensationEntryStatus.Closed,
    ]);
  });

  it("a lift frees what it sealed: the next open entry is kept", () => {
    const registry = new CompensationRegistry();
    const late = vi.fn();
    const lift = registry.seal(TREE, all, late);

    lift();
    registry.write(TREE, [entryOf("after")]);

    expect(late).not.toHaveBeenCalled();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["after"]);
  });

  it("lifting one of two seals leaves the other", () => {
    const registry = new CompensationRegistry();
    const [first, second] = [vi.fn(), vi.fn()];
    const lift = registry.seal(TREE, (entry) => entry.executionId === "child-1", first);
    registry.seal(TREE, (entry) => entry.executionId === "child-2", second);

    lift();
    registry.write(TREE, [
      entryOf("one", { executionId: "child-1" }),
      entryOf("two", { executionId: "child-2" }),
    ]);

    expect(first).not.toHaveBeenCalled();
    expect(second).toHaveBeenCalledOnce();
  });

  it("a tree's last seal lifted: no sealed tree left behind; one of two lifted: still sealed", () => {
    const registry = new CompensationRegistry();
    const first = registry.seal(TREE, all, vi.fn());
    const second = registry.seal(TREE, all, vi.fn());

    first();
    const withOne = registry.sealedTrees;
    second();

    expect([withOne, registry.sealedTrees]).toEqual([1, 0]);
  });

  it("an old seal lifted again after a new one: the new one stays", () => {
    const registry = new CompensationRegistry();
    const [old, current] = [vi.fn(), vi.fn()];
    const lift = registry.seal(TREE, all, old);
    lift();
    registry.seal(TREE, all, current);

    lift();
    registry.write(TREE, [entryOf("late")]);

    expect(current).toHaveBeenCalledOnce();
  });
});

describe("#1934: queued children without a root pass on the same instance", () => {
  it("drops a child's entries, writers and sequence when its worker finishes and no root pass runs here", () => {
    const registry = new CompensationRegistry();
    const leave = registry.enterChild(TREE, "child-lease-1");
    registry.nextSequence(TREE, 0);
    registry.write(TREE, [entryOf("a", { executionId: "child-1" })], "child-lease-1");
    expect(registry.entriesOf(TREE, all)).toHaveLength(1);
    expect(registry.trackedTrees).toBe(1);

    leave();

    expect(registry.entriesOf(TREE, all)).toHaveLength(0);
    expect(registry.trackedTrees).toBe(0);
    expect(registry.nextSequence(TREE, 0)).toBe(1);
  });

  it("drops only the finished child's entries when another child of the same tree is still running", () => {
    const registry = new CompensationRegistry();
    const leaveFirst = registry.enterChild(TREE, "child-lease-1");
    const leaveSecond = registry.enterChild(TREE, "child-lease-2");
    expect(registry.nextSequence(TREE, 0)).toBe(1);
    registry.write(TREE, [entryOf("a", { executionId: "child-1" })], "child-lease-1");
    registry.write(TREE, [entryOf("b", { executionId: "child-2" })], "child-lease-2");

    leaveFirst();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["b"]);
    expect(registry.nextSequence(TREE, 0)).toBe(2);

    leaveSecond();
    expect(registry.entriesOf(TREE, all)).toEqual([]);
    expect(registry.trackedTrees).toBe(0);
  });

  it("keeps a finished child's entries while a root pass runs on the same instance until forget", () => {
    const registry = new CompensationRegistry();
    const leaveRoot = registry.enterRoot(TREE);
    const leaveChild = registry.enterChild(TREE, "child-lease-1");
    registry.write(TREE, [entryOf("a", { executionId: "child-1" })], "child-lease-1");

    leaveChild();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["a"]);

    registry.forget(TREE);
    leaveRoot();
    leaveRoot();
    expect(registry.entriesOf(TREE, all)).toEqual([]);
    expect(registry.trackedTrees).toBe(0);
  });

  it("drops a child's sequence even when it wrote no entry and no root runs here", () => {
    const registry = new CompensationRegistry();
    const leave = registry.enterChild(TREE, "child-lease-1");
    expect(registry.nextSequence(TREE, 4)).toBe(5);

    leave();

    expect(registry.trackedTrees).toBe(0);
    expect(registry.nextSequence(TREE, 0)).toBe(1);
  });

  it("tracks overlapping root passes and ignores duplicate leave calls on roots and children", () => {
    const registry = new CompensationRegistry();
    const leaveRoot1 = registry.enterRoot(TREE);
    const leaveRoot2 = registry.enterRoot(TREE);

    // calling the first root's leave twice must not drop the second root's hold
    leaveRoot1();
    leaveRoot1();
    const leaveChild1 = registry.enterChild(TREE, "child-lease-1");
    registry.write(TREE, [entryOf("a", { executionId: "child-1" })], "child-lease-1");
    leaveChild1();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["a"]);

    // overlapping works on the same child scope: duplicate leave of the first work keeps the second alive
    const leaveSame1 = registry.enterChild(TREE, "child-lease-same");
    const leaveSame2 = registry.enterChild(TREE, "child-lease-same");
    registry.write(TREE, [entryOf("same", { executionId: "child-2" })], "child-lease-same");
    leaveRoot2();
    leaveSame1();
    leaveSame1();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["a", "same"]);

    leaveSame2();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["a"]);

    // after both roots left, a newly finished child drops its entries immediately
    const leaveAfter = registry.enterChild(TREE, "child-lease-3");
    registry.write(TREE, [entryOf("c", { executionId: "child-3" })], "child-lease-3");
    leaveAfter();
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["a"]);
  });

  it("keeps a remaining child active across forget when another child leaves, and drops forgotten entries when the child finishes", () => {
    const registry = new CompensationRegistry();
    const leaveRoot = registry.enterRoot(TREE);
    const leaveFirst = registry.enterChild(TREE, "child-lease-1");
    const leaveSecond = registry.enterChild(TREE, "child-lease-2");
    registry.write(TREE, [entryOf("b", { executionId: "child-2" })], "child-lease-2");

    // first child leaves while second child is still active: #atWork must keep second child
    leaveFirst();
    registry.forget(TREE);
    expect(registry.entriesOf(TREE, all).map((entry) => entry.key)).toEqual(["b"]);

    // even though the root pass is still active, forget marked child-lease-2 as forgotten so its leave drops its entry
    leaveSecond();
    expect(registry.entriesOf(TREE, all)).toEqual([]);
    leaveRoot();
  });

  it("keeps a tree's sequence across forget while a child with no entries is still at work", () => {
    const registry = new CompensationRegistry();
    const leave = registry.enterChild(TREE, "child-lease-1");
    expect(registry.nextSequence(TREE, 5)).toBe(6);

    registry.forget(TREE);

    expect(registry.nextSequence(TREE, 0)).toBe(7);
    leave();
    expect(registry.trackedTrees).toBe(0);
  });

  it("keeps a child entry's writer when a later write omits scopeKey", () => {
    const registry = new CompensationRegistry();
    const leave = registry.enterChild(TREE, "child-lease-1");
    registry.write(TREE, [entryOf("a", { executionId: "child-1" })], "child-lease-1");
    registry.write(TREE, [entryOf("a", { executionId: "child-1", sequence: 2 })]);

    registry.forget(TREE);

    expect(registry.entriesOf(TREE, all).map((entry) => [entry.key, entry.sequence])).toEqual([
      ["a", 2],
    ]);
    leave();
    expect(registry.entriesOf(TREE, all)).toEqual([]);
    expect(registry.trackedTrees).toBe(0);
  });
});
