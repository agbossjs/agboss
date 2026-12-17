import {
  normalizeCaseItemId,
  whyIntentDoesNotCover,
  type IntentChange,
  type ItemStatus,
} from "@agboss/core/internal";
import type { Analysis } from "./approve-analysis.js";

/**
 * What a person reads before touching the key for an intent change, or for signatures under one (#1589): the nodes, the
 * cohorts and the cases it covers, and how many cases of the project that is now.
 */

/** What one intent change covers in this project. */
export interface IntentBlastRadius {
  readonly itemId: string;
  readonly workflow: string;
  readonly cohorts: readonly string[];
  readonly nodes: readonly string[] | "all";
  readonly cases: readonly string[] | "all-matching";
  /** The cases of the project it covers now. */
  readonly matchedCaseIds: readonly string[];
}

/** How many ids are printed before the rest is counted. */
const PRINTED = 10;

/** The cases of the project (signed or waiting) whose cohorts, nodes and name the intent change's scope covers. */
export function blastRadiusOf(
  intent: IntentChange,
  itemId: string,
  found: Analysis,
): IntentBlastRadius {
  const matched = [...found.surfaces.keys()]
    .filter((id) => id.startsWith("case:"))
    .filter(
      (id) =>
        whyIntentDoesNotCover(intent, {
          itemId: id,
          cohorts: found.cohorts.get(id) ?? ["*"],
          nodes: found.nodes.get(id),
        }) === undefined,
    )
    .sort();
  return {
    itemId,
    workflow: intent.workflow,
    cohorts: intent.scope.cohorts,
    nodes: intent.scope.nodes ?? "all",
    cases: intent.scope.cases?.map(normalizeCaseItemId) ?? "all-matching",
    matchedCaseIds: matched,
  };
}

/** The intent changes a signature is about: the ones chosen to be signed, and the one the chosen items are signed under. */
export function intentsOfSigning(
  found: Analysis,
  chosen: readonly ItemStatus[],
  under:
    { readonly itemId: string; readonly current: { readonly intent: IntentChange } } | undefined,
): readonly IntentBlastRadius[] {
  const ids = [
    ...chosen.map((one) => one.itemId).filter((id) => id.startsWith("intent-change:")),
    ...(under === undefined ? [] : [under.itemId]),
  ];
  return [...new Set(ids)].flatMap((id) => {
    const intent = found.intentFiles.intents.get(id)?.intent;
    return intent === undefined ? [] : [blastRadiusOf(intent, id, found)];
  });
}

/** The lines that say it. */
export function blastRadiusLines(radius: IntentBlastRadius): readonly string[] {
  const shown = radius.matchedCaseIds.slice(0, PRINTED).join(", ");
  const more = radius.matchedCaseIds.length - PRINTED;
  return [
    `blast radius of ${radius.itemId}:`,
    `  cohorts: ${radius.cohorts.join(", ")} · nodes: ${radius.nodes === "all" ? "every node of the workflow" : radius.nodes.join(", ")} · cases: ${radius.cases === "all-matching" ? "every case matching the cohorts and nodes" : radius.cases.join(", ")}`,
    `  covers ${String(radius.matchedCaseIds.length)} case(s) in this project${shown === "" ? "" : `: ${shown}${more > 0 ? ` … ${String(more)} more` : ""}`}`,
  ];
}
