import { ChangeKind, headsOf, type VerifiedRecord } from "@agboss/core/internal";
import {
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { itemIdsOf, listFlag } from "./item-flags.js";
import {
  approvedIntentOf,
  baseCohortsOf,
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
    const live = (heads.get(itemId) ?? []).filter(
      (one) => one.entry.changeKind !== ChangeKind.Retire,
    );
    return {
      itemId,
      moves: ["retirement"],
      baseCohorts: baseCohortsOf(live),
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
    `agboss eval deprecate ${ids.join(" ")} --reason "${reason}" --key <your hardware key>`,
  );
  const heads = headsOf(found.trust.ledger?.records ?? new Map());
  const intentChangeId = retirementIntentOf(context, found, ids, heads);
  const items = ids.map((id) =>
    retirement(
      id,
      heads,
      found.surfaces,
      reason,
      guardedIds([id]).length > 0 ? intentChangeId : undefined,
    ),
  );
  const batchId = signAndAppend(context, found, registry, items, "eval deprecate");
  context.say(
    `retired ${String(items.length)} items in batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return { result: { retired: ids, batchId }, modified: [found.trust.paths.ledger] };
}
