/** #1878: the count of takeovers without progress, in the tree's keys: each takeover once, a position and a lift each begin it anew. */
import { describe, expect, it } from "vitest";
import type { DeathKind } from "../../src/app/takeover-owed.js";
import { countedTakeover, forgottenTakeovers } from "../../src/app/takeover-streak.js";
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
});

describe("#1878: forgottenTakeovers", () => {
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
