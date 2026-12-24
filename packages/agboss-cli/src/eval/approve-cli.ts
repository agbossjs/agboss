import {
  ChangeKind,
  groupChanges,
  ItemState,
  waitingOf,
  type ChangeGroup,
  type ItemStatus,
} from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { itemIdsOf } from "./item-flags.js";
import {
  approvedIntentOf,
  requireCovered,
  requireIntentFits,
  semanticItemsOf,
} from "./approve-intent.js";
import {
  type Analysis,
  analyse,
  describeGroup,
  requireHuman,
  requireRegistry,
  signAndAppend,
} from "./approve-analysis.js";
import { itemsToSign } from "./approve-items.js";
import { renamePlanOf, type RenamePlan } from "./approve-rename.js";
import { blastRadiusLines, intentsOfSigning } from "./approve-blast-radius.js";

/**
 * `agboss eval approve` (#1467, #870, #1449): the signature itself. `approved` is derived from the ledger, never written
 * next to the content: approving appends one signed batch to `eval/approvals.jsonl` — one touch, 1 or 800
 * items — after showing each distinct change once with its count.
 */

const KINDS: Readonly<Record<string, ChangeKind>> = {
  structural: ChangeKind.Structural,
  calibration: ChangeKind.Calibration,
};

const SIGNABLE: ReadonlySet<ItemState> = new Set([
  ItemState.Draft,
  ItemState.Stale,
  ItemState.Forked,
]);

/** The items `eval approve` signs: what waits and is not a removal (a removal is `deprecate`), narrowed by `--item`. */
function signableOf(
  statuses: readonly ItemStatus[],
  only: readonly string[] | undefined,
  renamed?: readonly string[],
): ItemStatus[] {
  return statuses.filter(
    (one) =>
      SIGNABLE.has(one.state) &&
      (only === undefined || only.includes(one.itemId) || renamed?.includes(one.itemId) === true),
  );
}

/** The kind `--kind` names for the items that do not change what is right. */
function kindOf(context: CommandContext): ChangeKind {
  const kind = KINDS[textOption(context.values, "kind") ?? "structural"];
  if (kind !== undefined) return kind;
  throw usageError(
    "eval approve",
    "usage.option-value",
    "--kind is structural or calibration (a change of what is right is signed with --intent <workflow>/<id>, #1449)",
  );
}

/** The items whose signature changes what is right and the intent change `--intent` names, checked: each needs one, and one needs each. */
function intentRulesOf(context: CommandContext, found: Analysis, chosen: readonly ItemStatus[]) {
  const semantic = semanticItemsOf(chosen, found.surfaces, found.cohorts, found.nodes);
  const intent = approvedIntentOf(context, found, "eval approve");
  requireIntentFits(chosen, found, semantic, intent !== undefined);
  if (intent !== undefined) requireCovered("eval approve", intent, semantic);
  return { semantic, intent };
}

/** What a person is shown before the key is touched: each distinct change once with its count, what changes what is right, and the blast radius of every intent change involved (#1589). */
function announce(
  context: CommandContext,
  found: Analysis,
  chosen: readonly ItemStatus[],
  ruled: ReturnType<typeof intentRulesOf>,
  radii: ReturnType<typeof intentsOfSigning>,
): readonly ChangeGroup[] {
  const groups = groupChanges(waitingOf(chosen, found.surfaces));
  context.say(`you are signing ${String(chosen.length)} items:`);
  for (const group of groups) context.say(`  ${describeGroup(group)}`);
  const { intent, semantic } = ruled;
  if (intent !== undefined)
    context.say(
      `${String(semantic.length)} of them change what is right, under ${intent.itemId}: ${intent.current.intent.statement}`,
    );
  for (const radius of radii) for (const line of blastRadiusLines(radius)) context.say(line);
  if (found.trust.mode === "ssh-key")
    context.warn(
      "a software key does not protect against an agent that can read it (signing mode ssh-key)",
    );
  return groups;
}

/** What a rename of the batch moves, said before the key is touched. */
function sayRenames(context: CommandContext, rename: RenamePlan | undefined): void {
  if (rename === undefined) return;
  context.say(`${String(rename.entries.length)} signed items are renamed, in the same batch:`);
  for (const [from, to] of rename.pairs) context.say(`  ${from} → ${to}`);
}

/** `agboss eval approve --key <path> [--suite <name>] [--item <id,…>] [--kind structural|calibration] [--intent <workflow>/<id>] [--reason <text>]`. */
export async function evalApproveCommand(context: CommandContext): Promise<CommandOutcome> {
  if (textOption(context.values, "judge") !== undefined)
    return (await import("./judge-fixtures-cli.js")).approveJudgeFixturesCommand(context);
  if (textOption(context.values, "baseline") !== undefined)
    return (await import("./approve-waiver.js")).approveWaiverCommand(context);
  const suite = textOption(context.values, "suite");
  const kind = kindOf(context);
  const found = await analyse(context);
  const only = itemIdsOf(context, found, "eval approve");
  const registry = requireRegistry(found.trust, "eval approve");
  requireHuman(
    context,
    found.trust,
    "eval approve",
    commandLineOf("eval approve", [
      ["suite", suite],
      ["key", blank("<your hardware key>")],
    ]),
  );
  const rename = renamePlanOf(context, found);
  const chosen = signableOf(found.statuses, only, rename?.newIds);
  if (chosen.length === 0 && rename === undefined) {
    context.say("nothing waits for a signature");
    return { result: { signed: 0 } };
  }
  const ruled = intentRulesOf(context, found, chosen);
  const radii = intentsOfSigning(found, chosen, ruled.intent);
  const groups = announce(context, found, chosen, ruled, radii);
  const items = [
    ...itemsToSign(found, chosen, {
      kind,
      reason: textOption(context.values, "reason"),
      semanticIds: new Set(ruled.semantic.map((one) => one.itemId)),
      intentChangeId: ruled.intent?.itemId,
    }),
    ...(rename?.entries ?? []),
  ];
  sayRenames(context, rename);
  const batchId = signAndAppend(context, found, registry, items, "eval approve");
  context.say(
    `signed ${String(items.length)} items in batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return {
    result: { signed: items.length, batchId, groups, intentBlastRadius: radii },
    modified: [found.trust.paths.ledger],
  };
}
