import { expect } from "vitest";
import { isTreeDataProbe, type ProbedTree } from "../../infrastructure/tree-data-probe.js";
import type { ErasureContractTarget, ErasureStores } from "./erasure-data.js";
import { inWorld } from "./erasure-world.js";
import { PLANTED_ROWS } from "./tree-data-probe-rows.js";
import type { FoundBy, PlantedRow, RowKeys } from "./tree-data-probe-writers.js";
import { OWNER, TENANT, type ProbeCase } from "./tree-data-probe-world.js";

/**
 * Each collection asked by each key on its own (#1689): one row alone in a world, and the question that names only the key it
 * is found by — the root without a thread, an execution id of the tree with a root the row does not name, the thread of a tree
 * the row is not of. A probe that ignores the execution ids, answers only when the thread is given, or forgets a table fails
 * the case that says so.
 */

const KEYS: RowKeys = {
  tenantId: TENANT,
  ownerId: OWNER,
  threadId: "row-thread",
  root: "row-root",
  child: "row-child",
};

/** A tree with nothing of the row's: what each question changes in one key. */
const STRANGER: ProbedTree = {
  tenantId: TENANT,
  rootExecutionId: "stranger",
  executionIds: ["stranger", "stranger/child"],
};

/** The question that names the row by this key alone. */
const QUESTIONS: Readonly<Record<FoundBy, ProbedTree>> = {
  root: { tenantId: TENANT, rootExecutionId: KEYS.root, executionIds: [KEYS.root] },
  execution: { ...STRANGER, executionIds: [...STRANGER.executionIds, KEYS.child] },
  thread: { ...STRANGER, threadId: KEYS.threadId },
};

/** What the store answers to `tree`; one without the probe fails the case, named. */
async function answerOf(
  stores: ErasureStores,
  row: PlantedRow,
  tree: ProbedTree,
): Promise<boolean> {
  const store = stores[row.store];
  if (!isTreeDataProbe(store)) throw new Error(`${row.store} has no holdsDataOf`);
  return store.holdsDataOf(tree);
}

const caseOf = (target: ErasureContractTarget, row: PlantedRow): ProbeCase => ({
  name: `#1689 one row: ${row.store} says it holds a row of ${row.collection}, asked by the ${row.foundBy.join(" and by the ")} alone, and none of a tree with neither`,
  run: () =>
    inWorld(target, async ({ world }) => {
      const { stores } = world;
      // a set without this store holds no row of it: said, so a runner that requires assertions reads a pass
      if (stores[row.store] === undefined) {
        expect(stores[row.store], `${row.store} is not in this set`).toBeUndefined();
        return;
      }
      await row.plant(stores, KEYS);

      for (const by of row.foundBy)
        expect(
          await answerOf(stores, row, QUESTIONS[by]),
          `${row.store} does not see its row of ${row.collection} by the ${by}`,
        ).toBe(true);
      const strangers = [
        { ...STRANGER, threadId: "stranger-thread" },
        ...row.foundBy.map((by) => ({ ...QUESTIONS[by], tenantId: "another-tenant" })),
      ];
      // the checkpoints of a store that keeps no tenant per thread may err on holding: only a stranger's tree is asked
      const asked = row.store === "checkpointer" ? strangers.slice(0, 1) : strangers;
      for (const stranger of asked)
        expect(
          await answerOf(stores, row, stranger),
          `${row.store} takes its row of ${row.collection} for ${JSON.stringify(stranger)}'s`,
        ).toBe(false);
    }),
});

/** One case for each collection a tree's or a thread's rows are in. */
export const plantedRowCases = (target: ErasureContractTarget): readonly ProbeCase[] =>
  PLANTED_ROWS.map((row) => caseOf(target, row));
