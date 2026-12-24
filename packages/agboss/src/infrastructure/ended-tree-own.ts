import type { EndedTreeSources } from "./ended-tree-gc.js";
import type { HoldsDataOfEach } from "./tree-data-probe.js";
import { TreeGone } from "./tree-gone.js";

/**
 * Which ended trees are this application's (#1689): two applications may share a lease store and no other one, so a tree whose
 * record is not here, or whose data no store here holds, may be the other's. The proof is what this application wrote itself: the
 * build identity of the tree in its own records. Without it the tree's rows stay — a row too many, never a living tree ended.
 */

/** The due rows left as not ours since the last read, for one of the two sweeps. */
interface NotOurs {
  readonly add: () => void;
  readonly taken: () => number;
}

const counted = new WeakMap<EndedTreeSources, Map<string, NotOurs>>();

export function notOursOf(sources: EndedTreeSources, rows: "leases" | "fences"): NotOurs {
  const kinds = counted.get(sources) ?? new Map<string, NotOurs>();
  counted.set(sources, kinds);
  const known = kinds.get(rows);
  if (known !== undefined) return known;
  let count = 0;
  const made: NotOurs = {
    add: () => (count += 1),
    taken: () => {
      const taken = count;
      count = 0;
      return taken;
    },
  };
  kinds.set(rows, made);
  return made;
}

/** `ask`, about the trees that are ours or that nothing ever ran under; any other one counts as held, and its row stays. */
export const ownHeld =
  (sources: EndedTreeSources, ask: HoldsDataOfEach): HoldsDataOfEach =>
  async (trees) => {
    const own: boolean[] = [];
    for (const tree of trees) own.push(tree.isUnused === true || (await sources.isOwn(tree)));
    const asked = trees.filter((_, at) => own[at] === true);
    const found = asked.length === 0 ? [] : [...(await ask(asked))];
    const answers: boolean[] = [];
    for (const isOwn of own) {
      const isHeld = isOwn ? found.shift() : true;
      // the stores stopped here: the trees behind were not asked about
      if (isHeld === undefined) break;
      if (!isOwn) notOursOf(sources, "fences").add();
      answers.push(isHeld);
    }
    return answers;
  };

/** How many build identities without a record one ask looks at, and where the last one stopped. */
const LOOKED_PER_ASK = 1000;
const stoppedAt = new WeakMap<EndedTreeSources, string | undefined>();

/** The build identities a sweep left that died after it collected their trees' fence rows: found among those without a record, and forgotten. */
export async function forgottenCollected(sources: EndedTreeSources): Promise<void> {
  const { application, builds, leases } = sources;
  if (application === undefined || builds?.unrecordedBuilds === undefined) return;
  const page = await builds.unrecordedBuilds({
    application,
    limit: LOOKED_PER_ASK,
    after: stoppedAt.get(sources),
  });
  stoppedAt.set(sources, page.next);
  const collected: { readonly tenantId: string; readonly rootExecutionId: string }[] = [];
  for (const tree of page.items) {
    const execution = { tenantId: tree.tenantId, executionId: tree.rootExecutionId };
    if ((await leases.treeGoneOf?.(execution)) === TreeGone.Collected) collected.push(tree);
  }
  if (collected.length > 0) await builds.forgetExecutionBuilds(collected);
}
