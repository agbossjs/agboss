import {
  ChangeKind,
  groupChanges,
  headsOf,
  ItemState,
  waitingOf,
  type ItemStatus,
  type ItemToSign,
  type Surface,
  type VerifiedRecord,
} from "@agboss/core/internal";
import {
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { itemIdsOf, listFlag } from "./item-flags.js";
import {
  analyse,
  describeGroup,
  requireHuman,
  requireRegistry,
  signAndAppend,
} from "./approve-analysis.js";

/**
 * `agboss eval approve | deprecate` (#1467, #870): the signature itself and the retirement of an item on purpose. `approved` is derived from the ledger, never written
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

/** The entry of a signature over an item's current surface, naming every head it replaces. */
const approval = (
  surface: Surface,
  previous: readonly VerifiedRecord[],
  kind: ChangeKind,
  reason: string | undefined,
): ItemToSign => ({
  itemId: surface.itemId,
  itemKind: surface.kind,
  surfaceHash: surface.hash,
  parts: surface.parts,
  previous,
  changeKind: kind,
  ...(reason === undefined ? {} : { reason }),
});

/** The items `eval approve` signs: what waits and is not a removal (a removal is `deprecate`), narrowed by `--item`. */
function signableOf(
  statuses: readonly ItemStatus[],
  only: readonly string[] | undefined,
): ItemStatus[] {
  return statuses.filter(
    (one) => SIGNABLE.has(one.state) && (only === undefined || only.includes(one.itemId)),
  );
}

/** `agboss eval approve --key <path> [--suite <name>] [--item <id,…>] [--kind structural|calibration] [--reason <text>]`. */
export async function evalApproveCommand(context: CommandContext): Promise<CommandOutcome> {
  if (textOption(context.values, "judge") !== undefined)
    return (await import("./judge-fixtures-cli.js")).approveJudgeFixturesCommand(context);
  if (textOption(context.values, "baseline") !== undefined)
    return (await import("./approve-waiver.js")).approveWaiverCommand(context);
  const suite = textOption(context.values, "suite");
  const kind = KINDS[textOption(context.values, "kind") ?? "structural"];
  if (kind === undefined)
    throw usageError(
      "eval approve",
      "usage.option-value",
      "--kind is structural or calibration (a semantic change is signed with its intent change, #1449)",
    );
  const found = await analyse(context);
  const only = itemIdsOf(context, found, "eval approve");
  const registry = requireRegistry(found.trust, "eval approve");
  requireHuman(
    context,
    found.trust,
    "eval approve",
    `agboss eval approve${suite === undefined ? "" : ` --suite ${suite}`} --key <your hardware key>`,
  );
  const chosen = signableOf(found.statuses, only);
  if (chosen.length === 0) {
    context.say("nothing waits for a signature");
    return { result: { signed: 0 } };
  }
  const groups = groupChanges(waitingOf(chosen, found.surfaces));
  context.say(`you are signing ${String(chosen.length)} items:`);
  for (const group of groups) context.say(`  ${describeGroup(group)}`);
  if (found.trust.mode === "ssh-key")
    context.warn(
      "a software key does not protect against an agent that can read it (signing mode ssh-key)",
    );
  const reason = textOption(context.values, "reason");
  const items = chosen.flatMap((one) => {
    const surface = found.surfaces.get(one.itemId);
    return surface === undefined ? [] : [approval(surface, one.heads, kind, reason)];
  });
  const batchId = signAndAppend(context, found, registry, items, "eval approve");
  context.say(
    `signed ${String(items.length)} items in batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return {
    result: { signed: items.length, batchId, groups },
    modified: [found.trust.paths.ledger],
  };
}

/** The retirement record of one item: its heads, and the surface it last had. */
function retirement(
  id: string,
  heads: ReadonlyMap<string, readonly VerifiedRecord[]>,
  surfaces: ReadonlyMap<string, Surface>,
  reason: string,
): ItemToSign {
  const previous = heads.get(id) ?? [];
  const last = previous[0];
  if (last === undefined)
    throw usageError("eval deprecate", "usage.option-value", `${id} has no approval to retire`);
  const surface = surfaces.get(id);
  return {
    itemId: id,
    itemKind: surface?.kind ?? last.entry.itemKind,
    surfaceHash: surface?.hash ?? last.entry.surfaceHash,
    previous,
    changeKind: ChangeKind.Retire,
    reason,
  };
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
  const items = ids.map((id) => retirement(id, heads, found.surfaces, reason));
  const batchId = signAndAppend(context, found, registry, items, "eval deprecate");
  context.say(
    `retired ${String(items.length)} items in batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return { result: { retired: ids, batchId }, modified: [found.trust.paths.ledger] };
}
