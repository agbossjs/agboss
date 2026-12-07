import { nodeNameOf } from "./evidence.js";
import { isApproved, type Seen } from "./seen.js";
import { BranchState, type BranchCoverage } from "./model.js";
import type { GraphNodeEntry } from "./graph.js";

/** The ways out of the routers of a selection: resolved only by an approved case that expects one and an approved run that took it (#867). */

/** The branches of every router of the selection. */
export function branchesOf(
  graph: ReadonlyMap<string, GraphNodeEntry>,
  nodes: ReadonlySet<string>,
  seen: readonly Seen[],
): readonly BranchCoverage[] {
  const approved = seen.filter(isApproved);
  const specified = new Set(approved.flatMap((one) => one.one.specifiesBranches ?? []));
  const reached = new Set(approved.flatMap((one) => one.evidence?.branches ?? []));
  return [...graph]
    .filter(([name, entry]) => nodes.has(name) && entry.node.routes.length > 0)
    .flatMap(([router, entry]) =>
      [...entry.node.routes].sort().map((target): BranchCoverage => {
        const key = `${router}>${nodeNameOf(target)}`;
        const isSpecified = specified.has(key);
        const isReached = reached.has(key);
        return {
          router,
          target,
          state: isSpecified && isReached ? BranchState.Resolved : BranchState.Unresolved,
          isSpecified,
          isReached,
          reasons: [
            ...(isSpecified ? [] : ["no approved case expects this route"]),
            ...(isReached ? [] : ["no approved run took it"]),
          ],
        };
      }),
    )
    .sort((a, b) => (`${a.router}>${a.target}` < `${b.router}>${b.target}` ? -1 : 1));
}
