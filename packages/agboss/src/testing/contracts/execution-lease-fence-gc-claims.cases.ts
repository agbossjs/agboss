import { expect } from "vitest";
import type { ExecutionLeaseRepository } from "../../infrastructure/execution-lease.repository.js";
import { TreeGone } from "../../infrastructure/tree-gone.js";
import { days } from "../../units/index.js";
import type { ContractCase } from "./define.js";
import {
  TENANT,
  collect,
  endedTree,
  leasesSwept,
  ownersTrees,
  type Instances,
} from "./execution-lease-fence-gc.cases.js";

/**
 * Claims that race the collection (#1689): `claimExecutionId` takes the same lock as the marking and the removal, so a child is
 * either claimed before the mark — then the question names it — or after it, and may write nothing; and a claim with the
 * tree's keys never writes the fence row again behind the removal. Many trees, claims before, while and after the stores are
 * asked: a store on a real connection interleaves them differently at every run.
 */

const TREES = 24;
const rootAt = (at: number): string => `claims-${String(at).padStart(2, "0")}`;

/** `TREES` ended trees whose lease rows are swept. */
async function manyEnded(instances: Instances): Promise<readonly string[]> {
  const roots = Array.from({ length: TREES }, (_, at) => rootAt(at));
  for (const root of roots) await endedTree(instances.first, root);
  await leasesSwept(instances);
  return roots;
}

/** Runs `claim` for a third of the trees beside the ask, for a third while the stores are asked, for the rest once it ended. */
async function collectedAmong(
  { clock, first }: Instances,
  roots: readonly string[],
  claim: (root: string) => Promise<void>,
): Promise<{ readonly gone: ReadonlySet<string>; readonly asked: ReadonlyMap<string, string[]> }> {
  const third = (at: number) => roots.filter((_, index) => index % 3 === at);
  const asked = new Map<string, string[]>();
  let isAsked = false;
  const [trees] = await Promise.all([
    collect(first, clock.now(), TREES * 2, async (tree) => {
      asked.set(tree.rootExecutionId, [...tree.executionIds]);
      if (!isAsked) {
        isAsked = true;
        await Promise.all(third(1).map(claim));
      }
      return false;
    }),
    ...third(0).map(claim),
  ]);
  await Promise.all(third(2).map(claim));
  return { gone: new Set(trees.map(({ rootExecutionId }) => rootExecutionId)), asked };
}

export const LEASE_FENCE_GC_CLAIM_CASES: readonly ContractCase<ExecutionLeaseRepository>[] = [
  {
    name: "#1689 race: a child claimed while its tree is collected is in the stores' question, or may write nothing",
    run: async (instances: Instances): Promise<void> => {
      const roots = await manyEnded(instances);
      const claimed = new Set<string>();
      const allowed = new Set<string>();

      const { gone, asked } = await collectedAmong(instances, roots, async (root) => {
        const child = { tenantId: TENANT, executionId: `${root}/late` };
        // refused: the tree was collected, there is no such execution and nothing of it is written
        if (!(await instances.second.claimExecutionId({ ...child, rootExecutionId: root }))) return;
        claimed.add(root);
        // not marked yet: from here on the child's data may land
        if ((await instances.second.treeGoneOf(child)) === undefined) allowed.add(root);
      });

      const unasked = [...allowed].filter(
        (root) => gone.has(root) && asked.get(root)?.includes(`${root}/late`) !== true,
      );
      expect(
        unasked,
        "collected although a child the stores were not asked about may write",
      ).toEqual([]);
      for (const root of claimed)
        expect(
          await instances.first.treeGoneOf({ tenantId: TENANT, executionId: `${root}/late` }),
        ).toBe(gone.has(root) ? TreeGone.Collected : undefined);
    },
  },
  {
    name: "#1689 race: a claim with the tree's keys while its fence row is removed writes no row again",
    run: async (instances: Instances): Promise<void> => {
      const roots = await manyEnded(instances);

      const { gone } = await collectedAmong(instances, roots, async (root) => {
        await instances.second.claimExecutionId({
          ...{ tenantId: TENANT, executionId: `${root}/keyed`, rootExecutionId: root },
          ...{ ownerId: `owner-of-${root}`, threadId: `thread-of-${root}` },
        });
      });

      await instances.clock.advance(days(1));
      for (const root of roots)
        expect(await ownersTrees(instances.first, `owner-of-${root}`), root).toEqual(
          gone.has(root) ? [] : [root],
        );
    },
  },
];
