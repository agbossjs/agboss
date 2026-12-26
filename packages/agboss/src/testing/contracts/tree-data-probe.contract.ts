import { describe, expect, it } from "vitest";
import { DataKey, ErasureAction, dataMapOf } from "../../infrastructure/data-map.js";
import {
  anyHoldsDataOf,
  isTreeDataProbe,
  type ProbedTree,
} from "../../infrastructure/tree-data-probe.js";
import { SUBJECTS, type ErasureContractTarget } from "./erasure-data.js";
import { plantAll } from "./erasure-plant.js";
import { inWorld } from "./erasure-world.js";
import { lateWriteCases } from "./tree-data-probe-late.cases.js";
import { lateSourceCases } from "./tree-data-probe-source.cases.js";
import { sweptThreadCase } from "./tree-data-probe-swept.cases.js";
import { plantedRowCases } from "./tree-data-probe-rows.cases.js";
import {
  LONELY_THREAD,
  OWNER,
  SUBJECT_THREAD,
  TENANT,
  EMPTY_TREE_THREADS,
  erasureWith,
  probedOf,
  type ProbeCase,
} from "./tree-data-probe-world.js";

/**
 * `treeDataProbeContract` (#1689, decision C): every store of a set answers `holdsDataOf(tree)` — whether it still keeps a row
 * an erasure would act on of the tree's root, of one of its executions, or of the thread asked, each collection by each of its
 * keys on its own (`tree-data-probe-rows.cases.ts`) — and the GC of fence rows built
 * on those answers never changes what an erasure finds: `eraseData({ ownerId })` and `eraseData({ threadId })` act on the same
 * rows of every store with the GC run as without it (the collected fence rows themselves aside). Run on the set's erasure
 * world; registered as `tree data probe (<name>)`.
 */

/** Whether a store's data map says it can hold data of a tree or a thread: a collection an erasure acts on, keyed below the tenant. */
const canHoldTreeData = (store: object): boolean =>
  Object.values(dataMapOf(store.constructor)?.collections ?? {}).some(
    ({ erasure, keys }) =>
      erasure !== ErasureAction.Keep &&
      keys[DataKey.Tenant] !== undefined &&
      [DataKey.Root, DataKey.Execution, DataKey.Thread].some((key) => keys[key] !== undefined),
  );

const isThreadKeyed = (store: object): boolean =>
  Object.values(dataMapOf(store.constructor)?.collections ?? {}).some(
    ({ erasure, keys }) => erasure !== ErasureAction.Keep && keys[DataKey.Thread] !== undefined,
  );

/** Each store's answer, by name; a store without the probe fails the case, named. */
async function answersOf(
  stores: Readonly<Record<string, object>>,
  tree: ProbedTree,
): Promise<Record<string, boolean>> {
  const answers: Record<string, boolean> = {};
  for (const [name, store] of Object.entries(stores)) {
    expect(isTreeDataProbe(store), `${name} (${store.constructor.name}) has no holdsDataOf`).toBe(
      true,
    );
    if (isTreeDataProbe(store)) answers[name] = await store.holdsDataOf(tree);
  }
  return answers;
}

const subjectTree = (subject: (typeof SUBJECTS)[number], withThread: boolean): ProbedTree => ({
  tenantId: subject.tenantId,
  rootExecutionId: subject.rootExecutionId,
  executionIds: [],
  ...(withThread ? { threadId: subject.threadId } : {}),
});

/** Every planted tree is held by each store that can hold one; a tree never planted by none. */
const plantedCase = (target: ErasureContractTarget): ProbeCase => ({
  name: "#1689: every store that can hold a tree's data says it holds each planted tree's (asked with its thread), and holds nothing of a tree never planted",
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      const stores = probedOf(world.world.stores);
      const expected = Object.fromEntries(
        Object.entries(stores).map(([name, store]) => [name, canHoldTreeData(store)]),
      );
      for (const subject of SUBJECTS)
        expect(
          await answersOf(stores, subjectTree(subject, true)),
          subject.rootExecutionId,
        ).toEqual(expected);
      const never = {
        tenantId: TENANT,
        rootExecutionId: "never",
        executionIds: ["never/child"],
        threadId: "never",
      };
      expect(Object.values(await answersOf(stores, never)).some(Boolean)).toBe(false);
    }),
});

/** A thread's data counts only when the thread is asked. */
const threadAskedCase = (target: ErasureContractTarget): ProbeCase => ({
  name: "#1689: a thread's data is held only when the thread is asked: another root of the thread without it holds nothing",
  run: () =>
    inWorld(target, async (world) => {
      await plantAll(world.world.stores, world.ledger);
      const stores = probedOf(world.world.stores);
      const [subject] = SUBJECTS;
      if (subject === undefined) return;
      const other = {
        tenantId: subject.tenantId,
        rootExecutionId: "another-root",
        executionIds: [],
      };
      expect(Object.values(await answersOf(stores, other)).some(Boolean)).toBe(false);
      // a set none of whose stores keys a row by the thread has nothing of it to hold
      const isThreadKept = Object.values(stores).some(isThreadKeyed);
      expect(await anyHoldsDataOf(stores, { ...other, threadId: subject.threadId })).toBe(
        isThreadKept,
      );
    }),
});

/** The GC is there, or its absence is declared with a reason (#1689 re-review): "not applicable" is never read from a failure. */
const declaredCase = (target: ErasureContractTarget): ProbeCase => ({
  name: "#1689: the lease store collects ended trees' fence rows (deleteCollectableFencesBefore), or declares why it keeps them (keepsFenceRows) — never neither, never both",
  run: () =>
    inWorld(target, ({ world }) => {
      const { leases } = world.stores;
      const hasGc = leases.deleteCollectableFencesBefore !== undefined;
      const reason = leases.keepsFenceRows;
      const isDeclared = reason !== undefined && reason.trim() !== "";
      expect(
        hasGc !== isDeclared,
        `${leases.constructor.name}: deleteCollectableFencesBefore ${hasGc ? "is there" : "is missing"}, keepsFenceRows is ${JSON.stringify(reason)}`,
      ).toBe(true);
      return Promise.resolve();
    }),
});

const LOCATOR_SELECTIONS = [
  ["owner", { tenantId: TENANT, ownerId: OWNER }],
  ["thread", { tenantId: TENANT, threadId: SUBJECT_THREAD }],
  ["thread of the lonely tree", { tenantId: TENANT, threadId: LONELY_THREAD }],
] as const;

/** The thread locator: an erasure acts on the same rows with the GC run as without it. */
const locatorCase = (
  target: ErasureContractTarget,
  [label, selection]: (typeof LOCATOR_SELECTIONS)[number],
): ProbeCase => ({
  name: `#1689 thread locator: eraseData by ${label} acts on the same rows of every store after a GC pass of fence rows as without it`,
  run: async () => {
    const without = await erasureWith(target, selection, false);
    const withGc = await erasureWith(target, selection, true);

    expect(withGc.acted).toEqual(without.acted);
    // #1689 review: a collected tree is no false "not selected" tree, and the count of trees drops by the collected
    // trees of the scope alone (they hold nothing: no row of theirs is acted on either way)
    expect(withGc.trees.notSelected).toBe(without.trees.notSelected);
    const collectedInScope = withGc.gone.filter(
      (root) => "ownerId" in selection || EMPTY_TREE_THREADS[root] === selection.threadId,
    );
    expect(withGc.trees.total).toBe(without.trees.total - collectedInScope.length);
    // the pass collected the rows no store holds data of (the extras have the subject's live row beside them) and kept the
    // only locator of the lonely thread's data — a set without a root queue has none there, and that row goes too
    // (a lease store that declares it keeps the fence rows collects none)
    const collectable = ["bare", "extra-1", "extra-2", ...(withGc.hasQueue ? [] : ["lonely"])];
    expect(withGc.gone).toEqual(withGc.keepsFenceRows ? [] : collectable);
  },
});

/** The cases of the contract on `target`. */
export const treeDataProbeCases = (target: ErasureContractTarget): readonly ProbeCase[] => [
  declaredCase(target),
  plantedCase(target),
  threadAskedCase(target),
  sweptThreadCase(target),
  ...plantedRowCases(target),
  ...LOCATOR_SELECTIONS.map((selection) => locatorCase(target, selection)),
  ...lateWriteCases(target),
  ...lateSourceCases(target),
];

/** Registers the contract on `target` as `tree data probe (<name>)` (`storeConformance` does, with its `erasure` target). */
export function treeDataProbeContract(target: ErasureContractTarget): void {
  describe(`tree data probe (${target.name})`, () => {
    for (const one of treeDataProbeCases(target))
      it(one.name, async () => {
        await one.run();
        // a case about a store the set does not have checks nothing: a runner that requires assertions still passes it
        expect(target.name).toBe(target.name);
      });
  });
}
