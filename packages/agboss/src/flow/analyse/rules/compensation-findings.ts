import { definedOf } from "../../../infrastructure/clock.js";
import { violation, type RuleViolation } from "../../../graph/rule-error.js";
import type { ComponentName } from "../../registry.js";
import { undoableOf, type Undoables } from "../compensation-state.js";
import {
  CompensationFindingKind,
  MAX_STATES,
  type CompensationFinding,
} from "../compensation-walk.js";

/**
 * What the path rules of declared compensation say (#339, #1756): each finding of `compensation-walk.ts` as its violation, and
 * the refusal of a flow the walks could not finish. The ways out are named and none is chosen: they differ for the business.
 */

type FindingOf<Kind extends CompensationFindingKind> = Extract<CompensationFinding, { kind: Kind }>;

/** `a`, `a and b`, `a, b and c`. */
function listed(items: readonly string[]): string {
  const last = String(items.at(-1));
  return items.length <= 1 ? last : `${items.slice(0, -1).join(", ")} and ${last}`;
}

const undoOf = (undoables: Undoables, action: ComponentName): string =>
  undoableOf(undoables, action).compensator;

const committerOf = (undoables: Undoables, action: ComponentName): string =>
  definedOf(
    undoableOf(undoables, action).committer,
    // Stryker disable next-line StringLiteral: the invariant's text, never read while it holds
    "an uncommitted action has a committer",
  );

/** Why one undo is not enough, and the way out that fits every repeat. */
const severalTimes = (undoables: Undoables, action: ComponentName): string =>
  `with a run of ${action} still open — ${action} can be open several times, and one visit of ` +
  `${undoOf(undoables, action)} undoes only the newest. Run ${action} in a child workflow of its own, or `;

function uncompensated(
  finding: FindingOf<CompensationFindingKind.Uncompensated>,
  undoables: Undoables,
): readonly RuleViolation[] {
  const { sidePath, finish, missing, isRepeated } = finding;
  if (isRepeated)
    return missing.map((action) => {
      const message =
        `the ${sidePath.label} can reach ${finish} ${severalTimes(undoables, action)}` +
        "leave out this .onError: the framework then undoes every run. In a loop, committedBy " +
        "before the next run also works";
      return violation("flow.uncompensated-action", message, [sidePath.node, action, finish]);
    });
  const undos = missing.map((action) => `${undoOf(undoables, action)} (compensates ${action})`);
  const fix =
    missing.length === 1
      ? "add it to the side path, or commit the action before it"
      : "add them to the side path, newest first, or commit the actions before it";
  const message = `the ${sidePath.label} reaches ${finish} without ${listed(undos)}; ${fix}`;
  return [violation("flow.uncompensated-action", message, [sidePath.node, ...missing, finish])];
}

function uncommitted(
  { action, finish, path, isRepeated }: FindingOf<CompensationFindingKind.Uncommitted>,
  undoables: Undoables,
): RuleViolation {
  const committer = committerOf(undoables, action);
  const end = isRepeated
    ? `${severalTimes(undoables, action)}run ${committer} before the next run of ${action}`
    : `with neither ${committer} nor ${undoOf(undoables, action)} — add one of them ` +
      "to that path, or leave committedBy out (a finish then commits it)";
  const message =
    `${action} is committed by ${committer}, but the path ${path.join(" → ")} reaches ` +
    `${finish} ${end}`;
  return violation("flow.uncommitted-action", message, [action, finish]);
}

function outOfOrder(
  { older, newer, path }: FindingOf<CompensationFindingKind.OutOfOrder>,
  undoables: Undoables,
): RuleViolation {
  const message =
    `${undoOf(undoables, older)} (compensates ${older}) runs before ` +
    `${undoOf(undoables, newer)} (compensates ${newer}) on the path ${path.join(" → ")} — ` +
    `undo newest first: ${undoOf(undoables, newer)}, then ${undoOf(undoables, older)}`;
  return violation("flow.compensation-out-of-order", message, [older, newer]);
}

export function findingViolations(
  finding: CompensationFinding,
  undoables: Undoables,
): readonly RuleViolation[] {
  switch (finding.kind) {
    case CompensationFindingKind.Uncompensated:
      return uncompensated(finding, undoables);
    case CompensationFindingKind.Uncommitted:
      return [uncommitted(finding, undoables)];
    case CompensationFindingKind.OutOfOrder:
      return [outOfOrder(finding, undoables)];
  }
}

/** The actions a message names before it counts the rest. */
const NAMED = 5;

/** `book-0-action, book-1-action, … 12 more`. */
function firstOf(actions: readonly ComponentName[]): string {
  const more = actions.length - NAMED;
  return actions.slice(0, NAMED).join(", ") + (more > 0 ? `, … ${String(more)} more` : "");
}

/**
 * `[flow.analysis-too-large]` (C5): the walks stopped, so a flow that leaves an action open could pass. The actions that share
 * an undo action are named when it was for them (#1749): only those must be walked together.
 */
export function tooLargeViolation(
  undoables: Undoables,
  sharing: ReadonlyMap<ComponentName, Undoables>,
): RuleViolation {
  const isShared = sharing.size > 0;
  const actions = isShared
    ? [...sharing.values()].flatMap((group) => [...group.keys()])
    : [...undoables.keys()];
  const groups = [...sharing].map(
    ([undo, group]) => `${undo} (compensates ${firstOf([...group.keys()])})`,
  );
  const which = isShared
    ? `that share one undo action: ${groups.join(" and ")}. Give each an undo action of its own, commit`
    : `(${firstOf(actions)}). Commit`;
  const message =
    `the undo of its actions cannot be checked — more than ${String(MAX_STATES)} combinations of ` +
    `open actions ${which} a group of them earlier with committedBy, let an action decide ` +
    "inside itself instead of a router that skips it, or move a group into a child workflow";
  return violation("flow.analysis-too-large", message, actions);
}
