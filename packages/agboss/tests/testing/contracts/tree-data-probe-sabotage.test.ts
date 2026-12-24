/**
 * #1689 (review of the fence GC, S1): the probes a satellite is likely to get wrong fail the published contract, each by
 * name — one that ignores the execution ids of the tree (a child's files and history), one that answers only when the thread
 * is given (a tree with a sibling in its thread is asked without it), one that forgets a table of several, and a payload
 * writer that does not look at the mark.
 */
import { describe, expect, it } from "vitest";
import {
  DataKey,
  ErasureAction,
  dataMapOf,
  type DataMap,
} from "../../../src/infrastructure/data-map.js";
import {
  isTreeDataProbe,
  type ProbedTree,
  type TreeDataProbe,
} from "../../../src/infrastructure/tree-data-probe.js";
import type { ErasureStores } from "../../../src/testing/contracts/erasure-data.js";
import { inWorld } from "../../../src/testing/contracts/erasure-world.js";
import { PLANTED_ROWS } from "../../../src/testing/contracts/tree-data-probe-rows.js";
import { probedOf } from "../../../src/testing/contracts/tree-data-probe-world.js";
import { sqliteErasureTarget } from "../../infrastructure/contracts/erasure-world.js";
import { inMemoryProbeTarget } from "../../infrastructure/contracts/in-memory-probe-world.js";
import { broken, failuresOf, overriding } from "./broken-stores.js";

type Probe = TreeDataProbe["holdsDataOf"];

/** Every probing store of the set with its probe replaced by `wrong`'s. */
const withProbes =
  (wrong: (real: Probe) => Probe) =>
  (stores: ErasureStores): ErasureStores => ({
    ...stores,
    ...Object.fromEntries(
      Object.entries(probedOf(stores)).map(([name, store]) => {
        if (!isTreeDataProbe(store)) throw new Error(`${name} has no holdsDataOf`);
        return [name, overriding(store, "holdsDataOf", wrong(store.holdsDataOf.bind(store)))];
      }),
    ),
  });

/** A probe that looks for the root alone: what a child kept by its own id is missed. */
const ignoresExecutionIds = withProbes((real) => (tree) => real({ ...tree, executionIds: [] }));

/** A probe that answers only when the thread is asked: a tree with a sibling row in its thread looks empty. */
const answersOnlyWithThread = withProbes(
  (real) => (tree: ProbedTree) =>
    tree.threadId === undefined ? Promise.resolve(false) : real(tree),
);

const rowCaseOf = (collection: string) => `a row of ${collection},`;

/** The collections whose one-row case failed. */
const failedCollections = (failures: ReadonlyMap<string, string>): string[] =>
  PLANTED_ROWS.map(({ collection }) => collection).filter((collection) =>
    [...failures.keys()].some((name) => name.includes(rowCaseOf(collection))),
  );

const foundBy = (key: "root" | "execution"): string[] =>
  PLANTED_ROWS.filter((row) => row.foundBy.includes(key)).map(({ collection }) => collection);

describe.each([inMemoryProbeTarget(), sqliteErasureTarget()])(
  "#1689: wrong probes fail the tree data probe contract ($name)",
  (target) => {
    it("the real stores pass it", async () => {
      expect([...(await failuresOf(target))]).toEqual([]);
    });

    it("a probe that ignores the execution ids fails for every collection a child's row is found in by its own id", async () => {
      const failures = await failuresOf(broken(target, ignoresExecutionIds));

      expect(failedCollections(failures).toSorted()).toEqual(foundBy("execution").toSorted());
      expect([...failures.values()].join("\n")).toContain(
        "a2aFiles does not see its row of files by the execution",
      );
    });

    it("a probe that answers only when the thread is given fails for every collection found by the root or an execution", async () => {
      const failures = await failuresOf(broken(target, answersOnlyWithThread));

      expect(failedCollections(failures).toSorted()).toEqual(
        [...new Set([...foundBy("root"), ...foundBy("execution")])].toSorted(),
      );
      expect([...failures.values()].join("\n")).toContain(
        "executionTrees does not see its row of execution_tree_keys by the root",
      );
    });

    it("a record store that forgets one of its tables (the pause answers) fails for that one, though its others answer", async () => {
      const forgetful = (stores: ErasureStores): ErasureStores => {
        const { records } = stores;
        if (records === undefined || !isTreeDataProbe(records))
          throw new Error("the set has a record store with a probe");
        // the pause answers are the one table of the store found by the root
        const probe: Probe = (tree) => records.holdsDataOf({ ...tree, rootExecutionId: "no-root" });
        return { ...stores, records: overriding(records, "holdsDataOf", probe) };
      };

      expect(failedCollections(await failuresOf(broken(target, forgetful)))).toEqual([
        "pause_answers",
      ]);
    });

    it("a store that writes a marked tree's payload fails the late-write case of that store", async () => {
      const unmarked = (stores: ErasureStores): ErasureStores => ({
        ...stores,
        executionHistory: overriding(stores.executionHistory ?? {}, "save", () =>
          Promise.resolve(),
        ) as NonNullable<ErasureStores["executionHistory"]>,
      });
      const failures = await failuresOf(broken(target, unmarked));

      expect(
        [...failures].find(([name]) => name.includes("(executionHistory: execution_history)"))?.[1],
      ).toContain("executionHistory wrote execution_history under the mark");
    });
  },
);

/**
 * The collections no case plants alone, and why: a thread's own rows that always stand beside the `threads` row of their
 * thread, the head an event of the stream always writes, and the build a tree rested under (no personal data; the lease
 * sweep drops it before the fence row can go).
 */
const HELD_THROUGH_ANOTHER = new Set([
  "thread_owners",
  "summaries",
  "execution_stream_heads",
  "agboss_execution_builds",
]);

const collectionsOf = (map: DataMap | undefined): string[] =>
  Object.entries(map?.collections ?? {})
    .filter(
      ([, { erasure, keys }]) =>
        erasure !== ErasureAction.Keep &&
        [DataKey.Root, DataKey.Execution, DataKey.Thread].some((key) => keys[key] !== undefined),
    )
    .map(([name]) => name);

it("#1689: every collection of the core's data maps found by a root, an execution or a thread is planted alone, or said why not", async () => {
  await inWorld(sqliteErasureTarget(), ({ world }) => {
    const mapped = Object.values(probedOf(world.stores)).flatMap((store) =>
      collectionsOf(dataMapOf(store.constructor)),
    );
    expect(mapped.length).toBeGreaterThan(0);
    const planted = new Set(PLANTED_ROWS.map(({ collection }) => collection));
    expect(mapped.filter((name) => !planted.has(name) && !HELD_THROUGH_ANOTHER.has(name))).toEqual(
      [],
    );
    return Promise.resolve();
  });
});
