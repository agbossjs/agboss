import { ALL_COHORT } from "../suite/cohorts.js";
import { isInvariantCohort, type IntentChange } from "./intent-change.js";

/**
 * What an intent change's scope covers (#1449, #1589): the cohorts an item had, the nodes it ran and the case it is — each
 * checked against what the base branch signed, never against the candidate.
 */

/** The item id of a case a `scope.cases` entry names: `case:<suite>/<case>` whether it was written with `case:` or not. */
export const normalizeCaseItemId = (ref: string): string =>
  ref.startsWith("case:") ? ref : `case:${ref}`;

/** The entries named more than once, each once. */
const repeatedOf = (entries: readonly string[]): readonly string[] => [
  ...new Set(entries.filter((one, at) => entries.indexOf(one) !== at)),
];

/** The problems of an intent change's scope that make it unusable: none for a draft that is still being written. */
export function scopeProblemsOf(intent: IntentChange): readonly string[] {
  const named = intent.scope.cohorts.filter(isInvariantCohort);
  const { nodes, cases } = intent.scope;
  return [
    ...(intent.scope.cohorts.length === 0 ? ["its scope names no cohort"] : []),
    ...named.map(
      (one) =>
        `its scope names ${one}, an invariant: no evaluation outcome relaxes Path Scope, compensation, budgets, tenancy or PII`,
    ),
    ...(nodes?.length === 0
      ? [
          "its scope.nodes is empty: omit nodes to cover every node of the workflow, or name at least one",
        ]
      : []),
    ...(cases?.length === 0
      ? ["its scope.cases is empty: omit cases to cover every matching case, or name at least one"]
      : []),
    ...(nodes === undefined ? [] : repeatedOf(nodes)).map(
      (one) => `its scope.nodes names ${one} more than once`,
    ),
    ...(cases === undefined ? [] : repeatedOf(cases.map(normalizeCaseItemId))).map(
      (one) => `its scope.cases names ${one} more than once`,
    ),
  ];
}

/** What an item is, for the scope of an intent change (#1589): what it was when the base signed it. */
export interface IntentTarget {
  /** The ledger item id: `case:<suite>/<case>` or `suite-policy:<suite>`. */
  readonly itemId?: string | undefined;
  /** The cohorts of the item when it was signed (`["*"]` when unrecorded). */
  readonly cohorts: readonly string[];
  /** The nodes of the item when it was signed; `undefined` when nobody recorded them and they cannot be resolved. */
  readonly nodes?: readonly string[] | undefined;
  /** For a `suite-policy:<suite>`: every active `case:<suite>/<case>` of the suite. */
  readonly suiteCaseIds?: readonly string[] | undefined;
}

const isSuitePolicy = (target: IntentTarget): boolean =>
  target.itemId?.startsWith("suite-policy:") === true;

/** What of an intent change's scope misses an item: the dimension, and why in words. */
export interface IntentMiss {
  readonly dimension: "invariant" | "cohorts" | "nodes" | "cases";
  readonly why: string;
}

const idOf = (target: IntentTarget): string => target.itemId ?? "the item";

const cohortMiss = (intent: IntentChange, target: IntentTarget): IntentMiss | undefined => {
  const { cohorts } = intent.scope;
  if (target.cohorts.some(isInvariantCohort))
    return {
      dimension: "invariant",
      why: `${idOf(target)} guards an invariant: no intent change covers an invariant`,
    };
  if (cohorts.some((one) => one === ALL_COHORT || target.cohorts.includes(one))) return undefined;
  return {
    dimension: "cohorts",
    why: `(${cohorts.join(", ")}) does not cover the cohorts it had when it was approved (${[...new Set(target.cohorts)].join(", ")})`,
  };
};

const nodeMiss = (nodes: readonly string[], target: IntentTarget): IntentMiss | undefined => {
  const own = target.nodes;
  if (own === undefined || own.length === 0)
    return {
      dimension: "nodes",
      why: `names nodes (${nodes.join(", ")}) and cannot be checked: the nodes the item ran when it was approved are not recorded and cannot be read from the base`,
    };
  // a suite's policy is retired only when every node the suite runs is named; a case needs one of its nodes named
  const inside = isSuitePolicy(target)
    ? own.every((one) => nodes.includes(one))
    : own.some((one) => nodes.includes(one));
  return inside
    ? undefined
    : {
        dimension: "nodes",
        why: `names nodes (${nodes.join(", ")}), which do not cover the nodes it ran when it was approved (${own.join(", ")})`,
      };
};

const caseMiss = (cases: readonly string[], target: IntentTarget): IntentMiss | undefined => {
  const allowed = new Set(cases.map(normalizeCaseItemId));
  const named = `names cases (${[...allowed].join(", ")}), which`;
  if (target.itemId?.startsWith("case:") === true)
    return allowed.has(target.itemId)
      ? undefined
      : { dimension: "cases", why: `${named} do not include ${target.itemId}` };
  if (!isSuitePolicy(target))
    return { dimension: "cases", why: `${named} cover cases only: ${idOf(target)} is no case` };
  const all = target.suiteCaseIds;
  return all !== undefined && all.length > 0 && all.every((one) => allowed.has(one))
    ? undefined
    : {
        dimension: "cases",
        why: `${named} do not include every active case of the suite, which retiring ${idOf(target)} covers`,
      };
};

/** Which dimension of the scope misses the target; none when the scope covers it. */
export function intentMissOf(intent: IntentChange, target: IntentTarget): IntentMiss | undefined {
  const { nodes, cases } = intent.scope;
  return (
    cohortMiss(intent, target) ??
    (nodes === undefined ? undefined : nodeMiss(nodes, target)) ??
    (cases === undefined ? undefined : caseMiss(cases, target))
  );
}

/** Why an intent change does not cover an item, in words; none when it does. */
export const whyIntentDoesNotCover = (
  intent: IntentChange,
  target: IntentTarget,
): string | undefined => intentMissOf(intent, target)?.why;

/**
 * Whether an intent change covers an item (#1449, #1589): the cohorts it had, the nodes it ran and the case it is.
 * A bare list of cohorts is the cohort-only shorthand of `{ cohorts }`.
 */
export function intentCovers(
  intent: IntentChange,
  target: readonly string[] | IntentTarget,
): boolean {
  const asTarget: IntentTarget = Array.isArray(target)
    ? { cohorts: target as readonly string[] }
    : (target as IntentTarget);
  return whyIntentDoesNotCover(intent, asTarget) === undefined;
}
