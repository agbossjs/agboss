import { ExecutionStatus } from "../../app/types.js";
import type { Class } from "../../components/injection.js";
import { nameOf } from "../../components/name-of.js";
import { sortedJson } from "../../flow/runtime/json.js";

/**
 * The relation a variant of a case has to the case's own run (#862, #1453 decision 52): a variant
 * is a rewording or a counterfactual of the case's last turn, and what must hold between its run and
 * the case's is always written, never assumed — a paraphrase keeps the decision (`sameDecision()`,
 * `sameRoute()`), a threshold-crossing counterfactual changes it on purpose (`expectedRoute(…)`,
 * `expectedFinish(…)`), a missing fact must make the run ask (`mustClarify()`), and `customRelation(…)`
 * is the typed predicate for anything else. The union is closed: a relation is data a run reads and a
 * signature covers, not a callback.
 */

/** What a run shows of itself, read from what it did: the non-gating `observed` of #1453 decision 52. */
export interface EvalObserved {
  /** How the last turn ended. */
  readonly status: ExecutionStatus;
  /** The finish it ended at, by name; none when it paused or failed, and for a node that has none. */
  readonly finish?: string;
  /**
   * The nodes it went through, in order (a workflow's path), or the one component a router
   * chose; empty for a node that does not route.
   */
  readonly route: readonly string[];
  /**
   * What it decided, the way a step record keeps it: `route:<node>`, `variant:<class>` or
   * `answer:<hash>`; for a workflow run the finish it ended at (`finish:<name>`).
   */
  readonly decision?: string;
  /** The tools it ran, each once, by name, sorted. */
  readonly tools: readonly string[];
}

/** Which relation a variant has. */
export enum VariantRelationKind {
  SameRoute = "same-route",
  SameDecision = "same-decision",
  MustClarify = "must-clarify",
  ExpectedRoute = "expected-route",
  ExpectedFinish = "expected-finish",
  Custom = "custom",
}

/** What a custom relation answers: `true` when it holds, else the reason it does not. */
export type CustomRelationResult = true | string;

/** A custom relation: a pure function of the two runs' observations. */
export type CustomRelationCheck = (
  base: EvalObserved,
  variant: EvalObserved,
) => CustomRelationResult;

/** The closed union of relations a variant declares. */
export type VariantRelation =
  | { readonly kind: VariantRelationKind.SameRoute }
  | { readonly kind: VariantRelationKind.SameDecision }
  | { readonly kind: VariantRelationKind.MustClarify }
  | { readonly kind: VariantRelationKind.ExpectedRoute; readonly target: Class }
  | { readonly kind: VariantRelationKind.ExpectedFinish; readonly finish: Class }
  | { readonly kind: VariantRelationKind.Custom; readonly check: CustomRelationCheck };

/** The variant's run goes the same way as the case's: the same nodes in the same order. */
export const sameRoute = (): VariantRelation =>
  Object.freeze({ kind: VariantRelationKind.SameRoute });

/** The variant's run decides what the case's decided (the same route, class or answer; for a workflow the same finish). */
export const sameDecision = (): VariantRelation =>
  Object.freeze({ kind: VariantRelationKind.SameDecision });

/** The variant lacks a fact the case had: its run stops to ask, it does not finish. */
export const mustClarify = (): VariantRelation =>
  Object.freeze({ kind: VariantRelationKind.MustClarify });

/** The variant crosses a threshold on purpose: its run goes through `target` (a node, a router's route). */
export const expectedRoute = (target: Class): VariantRelation =>
  Object.freeze({ kind: VariantRelationKind.ExpectedRoute, target });

/** The variant crosses a threshold on purpose: its run ends at `finish`. */
export const expectedFinish = (finish: Class): VariantRelation =>
  Object.freeze({ kind: VariantRelationKind.ExpectedFinish, finish });

/** Anything else: `check(base, variant)` is `true`, or the reason the relation does not hold. */
export const customRelation = (check: CustomRelationCheck): VariantRelation =>
  Object.freeze({ kind: VariantRelationKind.Custom, check });

/** The relation as plain data, by names — what a case's hash and a report read. */
export function relationDataOf(relation: VariantRelation): Readonly<Record<string, string>> {
  switch (relation.kind) {
    case VariantRelationKind.ExpectedRoute:
      return { kind: relation.kind, target: nameOf(relation.target) };
    case VariantRelationKind.ExpectedFinish:
      return { kind: relation.kind, finish: nameOf(relation.finish) };
    case VariantRelationKind.Custom:
      // the predicate's code is part of what a signature covers (#1466): its source text
      return { kind: relation.kind, check: relation.check.toString() };
    default:
      return { kind: relation.kind };
  }
}

const listed = (names: readonly string[]): string =>
  names.length === 0 ? "none" : names.join(" > ");

const sameRouteFailure = (base: EvalObserved, variant: EvalObserved): string | undefined =>
  sortedJson(base.route) === sortedJson(variant.route)
    ? undefined
    : `goes ${listed(variant.route)}, not ${listed(base.route)} (same-route)`;

const sameDecisionFailure = (base: EvalObserved, variant: EvalObserved): string | undefined =>
  base.decision === variant.decision
    ? undefined
    : `decides ${variant.decision ?? "nothing"}, not ${base.decision ?? "nothing"} (same-decision)`;

const mustClarifyFailure = (variant: EvalObserved): string | undefined =>
  variant.status === ExecutionStatus.Paused
    ? undefined
    : `ends ${variant.status}, it must stop to ask (must-clarify)`;

const expectedRouteFailure = (target: Class, variant: EvalObserved): string | undefined =>
  variant.route.includes(nameOf(target))
    ? undefined
    : `goes ${listed(variant.route)}, not through ${nameOf(target)} (expected-route)`;

const expectedFinishFailure = (finish: Class, variant: EvalObserved): string | undefined =>
  variant.finish === nameOf(finish)
    ? undefined
    : `ends at ${variant.finish ?? variant.status}, not ${nameOf(finish)} (expected-finish)`;

const customFailure = (
  check: CustomRelationCheck,
  base: EvalObserved,
  variant: EvalObserved,
): string | undefined => {
  const verdict = check(base, variant);
  return verdict === true ? undefined : `${verdict} (custom)`;
};

/**
 * Why the variant's run does not have its relation to the case's; `undefined` = it holds. Never a
 * value of either run: names and counts only.
 */
export function relationFailure(
  relation: VariantRelation,
  base: EvalObserved,
  variant: EvalObserved,
): string | undefined {
  switch (relation.kind) {
    case VariantRelationKind.SameRoute:
      return sameRouteFailure(base, variant);
    case VariantRelationKind.SameDecision:
      return sameDecisionFailure(base, variant);
    case VariantRelationKind.MustClarify:
      return mustClarifyFailure(variant);
    case VariantRelationKind.ExpectedRoute:
      return expectedRouteFailure(relation.target, variant);
    case VariantRelationKind.ExpectedFinish:
      return expectedFinishFailure(relation.finish, variant);
    case VariantRelationKind.Custom:
      return customFailure(relation.check, base, variant);
  }
}
