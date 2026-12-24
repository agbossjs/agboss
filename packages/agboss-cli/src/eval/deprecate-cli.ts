import { ChangeKind, headsOf, isRetirement, type VerifiedRecord } from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import {
  flagOption,
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { itemIdsOf, listFlag } from "./item-flags.js";
import {
  approvedIntentOf,
  activeCaseIdsOf,
  baseCohortsOf,
  baseNodesOf,
  intentRequiredMessage,
  isInvariantItem,
  requireCovered,
  type SemanticItem,
} from "./approve-intent.js";
import {
  type Analysis,
  analyse,
  requireHuman,
  requireRegistry,
  signAndAppend,
} from "./approve-analysis.js";
import { retirement } from "./approve-items.js";

/** `agboss eval deprecate` (#870, #1449): the retirement of an item on purpose; a case or a suite's policy is retired under an approved intent change. */

/** The items a retirement is asked for that guard what is right: a case or a suite's policy. */
const guardedIds = (ids: readonly string[]): readonly string[] =>
  ids.filter((id) => id.startsWith("case:") || id.startsWith("suite-policy:"));

/** The intent change a retirement needs, checked against what each guarded item was: the id, or none when no item needs one. */
function retirementIntentOf(
  context: CommandContext,
  found: Analysis,
  ids: readonly string[],
  heads: ReadonlyMap<string, readonly VerifiedRecord[]>,
): string | undefined {
  const guarded = guardedIds(ids);
  const intent = approvedIntentOf(context, found, "eval deprecate");
  const items: SemanticItem[] = guarded.map((itemId) => {
    const live = (heads.get(itemId) ?? []).filter((one) => !isRetirement(one.entry.changeKind));
    return {
      itemId,
      moves: ["retirement"],
      baseCohorts: baseCohortsOf(live),
      baseNodes: baseNodesOf(live, found.nodes.get(itemId)),
      ...(itemId.startsWith("suite-policy:")
        ? { suiteCaseIds: activeCaseIdsOf(found.statuses, itemId.slice("suite-policy:".length)) }
        : {}),
      invariant: isInvariantItem(live, found.cohorts.get(itemId)),
    };
  });
  if (guarded.length > 0 && intent === undefined)
    throw new CliError(
      "usage",
      "eval.intent-required",
      intentRequiredMessage("eval deprecate", items),
    );
  if (intent === undefined) return undefined;
  if (guarded.length === 0)
    throw usageError(
      "eval deprecate",
      "usage.option-value",
      "--intent names the intent change a case or a suite's policy is retired under; no item chosen is one",
    );
  requireCovered("eval deprecate", intent, items);
  return intent.itemId;
}

/** The items an invariant retirement is asked for: each must be a case that guards an invariant, and no intent change stands behind it (decision 119). */
function requireInvariants(
  context: CommandContext,
  found: Analysis,
  ids: readonly string[],
  heads: ReadonlyMap<string, readonly VerifiedRecord[]>,
): void {
  if (textOption(context.values, "intent") !== undefined)
    throw usageError(
      "eval deprecate",
      "usage.option-value",
      "--invariant retires an invariant under no intent change: drop --intent (no intent change covers an invariant)",
    );
  const others = ids.filter((id) => {
    const live = (heads.get(id) ?? []).filter((one) => !isRetirement(one.entry.changeKind));
    return !id.startsWith("case:") || !isInvariantItem(live, found.cohorts.get(id));
  });
  if (others.length > 0)
    throw usageError(
      "eval deprecate",
      "usage.option-value",
      `--invariant retires cases that guard an invariant; ${others.join(", ")} ${others.length === 1 ? "is" : "are"} not one: retire it without --invariant`,
    );
}

/** How the items are retired: as invariants (`--invariant`: no intent change, a banner before the touch) or under the intent change they need. */
function retirementOf(
  context: CommandContext,
  found: Analysis,
  ids: readonly string[],
  heads: ReadonlyMap<string, readonly VerifiedRecord[]>,
  reason: string,
): { readonly kind: ChangeKind; readonly intentChangeId: string | undefined } {
  if (!flagOption(context.values, "invariant"))
    return {
      kind: ChangeKind.Retire,
      intentChangeId: retirementIntentOf(context, found, ids, heads),
    };
  requireInvariants(context, found, ids, heads);
  context.say(
    `RETIRING AN INVARIANT: ${ids.join(", ")} stops guarding the suite for good, recorded as invariant-retire with the reason "${reason}"; touch the key only if that is meant`,
  );
  return { kind: ChangeKind.InvariantRetire, intentChangeId: undefined };
}

/** `agboss eval deprecate <item>… --reason <text> --key <path>`: the retirement record of an item that is gone or kept on purpose. */
export async function evalDeprecateCommand(context: CommandContext): Promise<CommandOutcome> {
  const given = requiredText(context.values, "reason");
  const named = ["item", "case", "judge", "tag"].some((flag) => listFlag(context, flag).length > 0);
  if (context.positionals.length < 2 && !named)
    throw usageError(
      "eval deprecate",
      "usage.missing-argument",
      "name the items to retire: agboss eval deprecate <item-id>… (or --case <names>, --judge <names>, --tag <tag>) --reason <text>",
    );
  if (given === "")
    throw usageError(
      "eval deprecate",
      "usage.missing-argument",
      "--reason <text> says why the item is retired",
    );
  const successor = textOption(context.values, "superseded-by");
  const reason = successor === undefined ? given : `${given} (superseded by ${successor})`;
  const found = await analyse(context);
  const ids = [
    ...new Set([
      ...context.positionals.slice(1),
      ...(itemIdsOf(context, found, "eval deprecate") ?? []),
    ]),
  ];
  const registry = requireRegistry(found.trust, "eval deprecate");
  requireHuman(
    context,
    found.trust,
    "eval deprecate",
    commandLineOf("eval deprecate", [
      ...ids,
      ["reason", reason],
      ["key", blank("<your hardware key>")],
    ]),
  );
  const heads = headsOf(found.trust.ledger?.records ?? new Map());
  const how = retirementOf(context, found, ids, heads, reason);
  const items = ids.map((id) =>
    retirement(
      id,
      heads,
      found.surfaces,
      reason,
      guardedIds([id]).length > 0 ? how.intentChangeId : undefined,
      how.kind,
    ),
  );
  const batchId = signAndAppend(context, found, registry, items, "eval deprecate");
  context.say(
    `retired ${String(items.length)} items in batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return { result: { retired: ids, batchId }, modified: [found.trust.paths.ledger] };
}
