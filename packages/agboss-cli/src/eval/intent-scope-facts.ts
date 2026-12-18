import type { Analysis } from "./approve-analysis.js";

/** What the scope of a draft intent change is held to for a case (#1589): its cohorts (the run's own first), its id and the nodes it runs. */
export const scopeFactsOf = (
  found: Analysis,
  itemId: string,
  reported: readonly string[] | undefined,
): {
  readonly cohorts: readonly string[];
  readonly itemId: string;
  readonly nodes: readonly string[] | undefined;
} => ({
  cohorts: reported ?? found.cohorts.get(itemId) ?? ["*"],
  itemId,
  nodes: found.nodes.get(itemId),
});
