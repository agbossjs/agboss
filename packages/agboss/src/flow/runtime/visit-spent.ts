import { joinedSpend } from "../../finops/pass-spend.js";
import type { UsageRecord } from "../../finops/usage.js";
import type { NodeOutcome, Reported } from "./node-runner.js";

/** A node's outcome with what its code reported besides it: the services' spend, the calls it made (#1586). */
export const spentOf = (
  outcome: NodeOutcome,
  reported: Reported,
): NodeOutcome & { readonly usage: readonly UsageRecord[] } => ({
  ...outcome,
  usage: joinedSpend(outcome.usage ?? [], reported.usage),
  actionCalls: [...(outcome.actionCalls ?? []), ...reported.actionCalls],
  a2aCalls: [...(outcome.a2aCalls ?? []), ...reported.a2aCalls],
});
