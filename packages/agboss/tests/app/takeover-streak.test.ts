/** #1878: the count of takeovers without progress, in the tree's keys: each takeover once, a position and a lift each begin it anew. */
import { describe, expect, it, vi } from "vitest";
import type { DeathKind } from "../../src/app/takeover-owed.js";
import {
  countedTakeover,
  forgottenTakeovers,
  heldDetailOf,
  isOfTakeovers,
  keptHeldDetail,
} from "../../src/app/takeover-streak.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { InMemoryDatabase } from "../../src/infrastructure/in-memory-database.js";
import { InMemoryExecutionTreeRepository } from "../../src/infrastructure/execution-tree.repository.js";

const TREE = { tenantId: "acme", rootExecutionId: "root-1" };
const HERE = { executionId: "root-1", digest: "here", kind: "counted" } as const;

const storeOf = () => new InMemoryExecutionTreeRepository(new InMemoryDatabase());

/** How many of the takeovers count. */
const count = async (streak: Promise<{ readonly counted: number }>): Promise<number> =>
  (await streak).counted;

describe("#1878: countedTakeover", () => {
  it("counts up at one position, and from one at another, for another execution and in another tree", async () => {
    const trees = storeOf();

    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(1);
    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(2);
    expect(await count(countedTakeover(trees, TREE, { ...HERE, digest: "there" }))).toBe(1);
    expect(await count(countedTakeover(trees, TREE, { ...HERE, executionId: "child-1" }))).toBe(1);
    expect(await count(countedTakeover(trees, { ...TREE, rootExecutionId: "root-2" }, HERE))).toBe(
      1,
    );
    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(3);
  });

  it("the claim of a child counts once, however often its reclaim is begun", async () => {
    const trees = storeOf();
    const claimed = (claim: string) => countedTakeover(trees, TREE, { ...HERE, claim });

    expect(await count(claimed("12:00"))).toBe(1);
    expect(await count(claimed("12:00"))).toBe(1);
    expect(await count(claimed("12:01"))).toBe(2);
    expect(await count(claimed("12:01"))).toBe(2);
    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(3);
  });

  it("those an outage explains are told apart, and a claim keeps what it was judged first (#1878)", async () => {
    const trees = storeOf();
    const taken = (kind: DeathKind, claim?: string) =>
      countedTakeover(trees, TREE, { ...HERE, kind, claim });

    expect(await taken("spared")).toStrictEqual({ counted: 0, spared: 1 });
    expect(await taken("counted")).toStrictEqual({ counted: 1, spared: 1 });
    expect(await taken("spared", "12:00")).toStrictEqual({ counted: 1, spared: 2 });
    expect(await taken("counted", "12:00")).toStrictEqual({ counted: 1, spared: 2 });
    expect(await taken("counted", "12:01")).toStrictEqual({ counted: 2, spared: 2 });
    // of a work too slow for its store call: they count, and are told apart as well
    expect(await taken("slow", "12:02")).toStrictEqual({ counted: 3, spared: 2, slow: 1 });
    expect(await taken("counted", "12:02")).toStrictEqual({ counted: 3, spared: 2, slow: 1 });
    expect(await taken("slow")).toStrictEqual({ counted: 4, spared: 2, slow: 2 });
  });

  it("two at once are two", async () => {
    const trees = storeOf();

    const counts = await Promise.all([1, 2, 3].map(() => countedTakeover(trees, TREE, HERE)));

    expect(counts.map(({ counted }) => counted).toSorted()).toEqual([1, 2, 3]);
  });

  it("stores takeovers at sequential 1-based keys with exact value format", async () => {
    const trees = storeOf();

    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(1);
    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(2);
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover/root-1/here/0/1")).toBe("counted ");
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover/root-1/here/0/2")).toBe("counted ");
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover/root-1/here/0/0")).toBeUndefined();
  });

  it("treats unknown kind prefixes and non-string stored values as counted", async () => {
    const trees = storeOf();
    await trees.saveIfAbsentInTree(TREE, "@agboss/takeover/root-1/here/0/1", "legacy");
    await trees.saveIfAbsentInTree(TREE, "@agboss/takeover/root-1/here/0/2", 42);

    expect(await countedTakeover(trees, TREE, HERE)).toStrictEqual({ counted: 3, spared: 0 });
  });
});

describe("#1878: isOfTakeovers", () => {
  it("recognizes only TakeoverLimit and TakeoverCeiling", () => {
    expect(isOfTakeovers(HoldReason.TakeoverLimit)).toBe(true);
    expect(isOfTakeovers(HoldReason.TakeoverCeiling)).toBe(true);
    expect(isOfTakeovers(HoldReason.EffectOutcomeUnknown)).toBe(false);
  });
});

describe("#1878: keptHeldDetail and heldDetailOf", () => {
  it("writes only when the detail changes, reads the last one, and ignores non-strings", async () => {
    const trees = storeOf();
    const saves = vi.spyOn(trees, "saveIfAbsentInTree");

    expect(await heldDetailOf(trees, TREE)).toBeUndefined();
    await keptHeldDetail(trees, TREE, "first detail");
    expect(saves).toHaveBeenCalledWith(TREE, "@agboss/takeover-held/0/0", "first detail");
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-held/0/0")).toBe("first detail");
    await keptHeldDetail(trees, TREE, "first detail");
    expect(saves).toHaveBeenCalledTimes(1);
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-held/0/1")).toBeUndefined();

    await keptHeldDetail(trees, TREE, "second detail");
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-held/0/1")).toBe("second detail");
    expect(await heldDetailOf(trees, TREE)).toBe("second detail");

    const dirty = storeOf();
    await dirty.saveIfAbsentInTree(TREE, "@agboss/takeover-held/0/0", 123);
    expect(await heldDetailOf(dirty, TREE)).toBeUndefined();
  });
});

describe("#1878: forgottenTakeovers", () => {
  it("does not probe lift(-1) when there are no prior lifts", async () => {
    const trees = storeOf();
    const reads = vi.spyOn(trees, "findByIdInTree");

    await forgottenTakeovers(trees, TREE, 0);

    expect(reads).not.toHaveBeenCalledWith(TREE, "@agboss/takeover-lift/-1");
    expect(await trees.findByIdInTree(TREE, "@agboss/takeover-lift/0")).toBe(0);
  });

  it("begins every count of the tree anew, each lift once more", async () => {
    const trees = storeOf();
    const child = { ...HERE, executionId: "child-1" };
    await countedTakeover(trees, TREE, HERE);
    await countedTakeover(trees, TREE, child);

    await forgottenTakeovers(trees, TREE, 1);
    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(1);
    expect(await count(countedTakeover(trees, TREE, child))).toBe(1);
    await forgottenTakeovers(trees, TREE, 2);
    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(1);
  });

  it("a lift done again for the same hold gives no further attempts", async () => {
    const trees = storeOf();
    await forgottenTakeovers(trees, TREE, 4);
    await countedTakeover(trees, TREE, HERE);

    await forgottenTakeovers(trees, TREE, 4);

    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(2);
  });

  it("leaves with the tree's other keys", async () => {
    const trees = storeOf();
    await countedTakeover(trees, TREE, HERE);
    await forgottenTakeovers(trees, TREE, 1);

    await trees.deleteAllInTree(TREE);

    expect(await count(countedTakeover(trees, TREE, HERE))).toBe(1);
  });
});
