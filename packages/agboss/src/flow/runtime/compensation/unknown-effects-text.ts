import { isToSettle, namedEffects, type UnknownEffect } from "./unknown-effects.js";

/**
 * What an operator reads about a tree held for effects of unknown outcome (#1850, #1843): a call is settled, an action is
 * looked at and undone by hand; and what the tree does then. Names and ids only.
 */

/** What becomes of a held tree when its hold is lifted: a cancel under way ends it, else it goes on from its step. */
export type OnHoldLift = "continues" | "ends";

const CALLS = "may have been carried out, and nobody knows";
const SETTLED =
  "Ask the other system, then settle each (app.settleOutboundCall, agboss executions settle-outbound <id>): a settled call is not sent again";
const PAID = "made a call that was carried out, and what undoes it cannot be told";
const BY_HAND =
  "Undo it by hand, then stop the execution (app.stop); a lift tries once more to learn it from the step";
const ACTIONS =
  "the instance that ran it was lost, and it did not succeed in a run after that; if the flow went on another way, that way may have done the same once more. A workflow is named when it is not known which of its actions ran. Look where the effect would be, undo it by hand if it is there, then lift the hold";

const AFTER: Readonly<Record<OnHoldLift, string>> = {
  continues: "the execution goes on from where it stopped",
  ends: "the execution, which was asked to end, ends",
};

/** The effects, what to do about each kind and, where it is known, what the tree does after that. */
export function unknownEffectsText(effects: readonly UnknownEffect[], onLift?: OnHoldLift): string {
  const calls = effects.filter(isToSettle);
  const paid = effects.filter(({ needsUndoByHand }) => needsUndoByHand === true);
  const mixed = effects.filter((effect) => effect.mixed !== undefined);
  const actions = effects.filter(
    ({ callId, mixed: hasMixed }) => callId === undefined && hasMixed === undefined,
  );
  const after = onLift === undefined ? "" : `. After that ${AFTER[onLift]}`;
  const parts = [
    ...(calls.length === 0 ? [] : [`${CALLS}: ${namedEffects(calls)}. ${SETTLED}`]),
    ...(paid.length === 0 ? [] : [`${PAID}: ${namedEffects(paid)}. ${BY_HAND}`]),
    ...(mixed.length === 0
      ? []
      : [
          `took effect and is not undone, because its undo would reach more than the step's own work, or nobody can say that it would not: ${namedEffects(mixed)}`,
        ]),
    ...(actions.length === 0
      ? []
      : [`may have taken effect, and nothing undoes it: ${namedEffects(actions)} — ${ACTIONS}`]),
  ];
  return `${parts.join(". ")}${after}`;
}
