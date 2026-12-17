import type { Analysis } from "./approve-analysis.js";

/** What the scope of a draft is held to for a case: its id and the nodes it runs (#1589). */
export const scopeFactsOf = (
  found: Analysis,
  itemId: string,
): { readonly itemId: string; readonly nodes: readonly string[] | undefined } => ({
  itemId,
  nodes: found.nodes.get(itemId),
});
