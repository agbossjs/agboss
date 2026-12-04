import {
  ChangeKind,
  intentCovers,
  isInvariantCohort,
  ItemState,
  scopeProblemsOf,
  semanticMovesOf,
  isIntentGuarded,
  type CurrentIntent,
  type ItemStatus,
  type Surface,
  type VerifiedRecord,
} from "@agboss/core/internal";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import type { Analysis } from "./approve-analysis.js";

/**
 * What `eval approve` and `eval deprecate` ask of a change of what is right (#1449): it is signed under an approved
 * intent change — a signed item itself — that covers the cohorts the case had when it was approved, and never over
 * an invariant. The kind of change is read from the parts that moved, not from `--kind`: a semantic change cannot be
 * signed as `structural`, and an intent change cannot be attached to one that is not semantic.
 */

/** One item whose approval changes what is right. */
export interface SemanticItem {
  readonly itemId: string;
  /** The semantic parts that moved; none when the earlier approval did not record its parts. */
  readonly moves: readonly string[] | undefined;
  /** The cohorts the case had when the base signed it; `*` alone when none were recorded. */
  readonly baseCohorts: readonly string[];
  readonly invariant: boolean;
}

const liveHeadsOf = (status: ItemStatus): readonly VerifiedRecord[] =>
  status.heads.filter((one) => one.entry.changeKind !== ChangeKind.Retire);

/** The cohorts an item had when it was last approved: what an intent change's scope is checked against. */
export const baseCohortsOf = (heads: readonly VerifiedRecord[]): readonly string[] => [
  ...new Set(heads.flatMap((one) => one.entry.cohorts ?? ["*"])),
];

/** Whether an item guards an invariant: it did when approved, or its cohorts say so now. */
export const isInvariantItem = (
  heads: readonly VerifiedRecord[],
  cohorts: readonly string[] | undefined,
): boolean =>
  heads.some((one) => one.entry.isInvariant === true) || (cohorts ?? []).some(isInvariantCohort);

/** The chosen items whose signature would change what is right: a stale or forked case or suite policy whose semantic parts moved. */
export function semanticItemsOf(
  chosen: readonly ItemStatus[],
  surfaces: ReadonlyMap<string, Surface>,
  cohorts: ReadonlyMap<string, readonly string[]>,
): readonly SemanticItem[] {
  return chosen.flatMap((status) => {
    const surface = surfaces.get(status.itemId);
    const heads = liveHeadsOf(status);
    if (surface === undefined || !isIntentGuarded(surface.kind) || heads.length === 0) return [];
    if (status.state !== ItemState.Stale && status.state !== ItemState.Forked) return [];
    const moves = heads
      .map((one) => semanticMovesOf(surface.kind, one.entry.parts, surface.parts))
      .reduce<readonly string[] | undefined>(
        (all, one) => (all === undefined || one === undefined ? undefined : [...all, ...one]),
        [],
      );
    if (moves?.length === 0) return [];
    return [
      {
        itemId: status.itemId,
        moves,
        baseCohorts: baseCohortsOf(heads),
        invariant: isInvariantItem(heads, cohorts.get(status.itemId)),
      },
    ];
  });
}

/** `<workflow>/<id>` or `intent-change:<workflow>/<id>`, as the item id. */
const itemIdOfGiven = (given: string): string =>
  given.startsWith("intent-change:") ? given : `intent-change:${given}`;

/** The approved intent change `--intent` names; a usage error says why a draft, an edited, a retired or an unknown one is no ground to sign under. */
export function approvedIntentOf(
  context: CommandContext,
  found: Analysis,
  command: string,
): { readonly itemId: string; readonly current: CurrentIntent } | undefined {
  const given = textOption(context.values, "intent");
  if (given === undefined) return undefined;
  const itemId = itemIdOfGiven(given);
  const current = found.intentFiles.intents.get(itemId);
  if (current === undefined)
    throw usageError(
      command,
      "usage.option-value",
      `--intent ${given}: no intent change file ${itemId.replace("intent-change:", "eval-suites/intent-changes/")}.intent.yaml`,
    );
  const state = found.statuses.find((one) => one.itemId === itemId)?.state;
  if (state !== ItemState.Approved)
    throw new CliError(
      "usage",
      "eval.intent-not-approved",
      `agboss ${command}: ${itemId} is ${state ?? "unknown"}, not approved: an intent change is a draft until an approver signs it (agboss eval approve --item ${itemId}) — a change made under it can only be signed after`,
    );
  const problems = scopeProblemsOf(current.intent);
  if (problems.length > 0)
    throw new CliError(
      "usage",
      "eval.intent-scope",
      `agboss ${command}: ${itemId}: ${problems.join("; ")}`,
    );
  return { itemId, current };
}

/** Refuses what no intent change can cover: an invariant, and a case whose base cohorts the scope does not reach. */
export function requireCovered(
  command: string,
  intent: { readonly itemId: string; readonly current: CurrentIntent },
  items: readonly SemanticItem[],
): void {
  const invariant = items.filter((one) => one.invariant);
  if (invariant.length > 0)
    throw new CliError(
      "usage",
      "eval.intent-covers-invariant",
      `agboss ${command}: ${invariant.map((one) => one.itemId).join(", ")} guard${invariant.length === 1 ? "s" : ""} an invariant: no intent change covers an invariant`,
    );
  const outside = items.filter((one) => !intentCovers(intent.current.intent, one.baseCohorts));
  if (outside.length > 0)
    throw new CliError(
      "usage",
      "eval.intent-scope",
      `agboss ${command}: the scope of ${intent.itemId} (${intent.current.intent.scope.cohorts.join(", ")}) does not cover the cohorts ${outside.map((one) => `${one.itemId} had when it was approved (${one.baseCohorts.join(", ")})`).join("; ")}`,
    );
}

/** The message that names what changes what is right and asks for an intent change. */
export const intentRequiredMessage = (command: string, items: readonly SemanticItem[]): string =>
  `agboss ${command}: ${String(items.length)} items change what is right and are signed under an approved intent change, whatever they are called: ${items
    .slice(0, 5)
    .map(
      (one) =>
        `${one.itemId} (${one.moves?.join(", ") ?? "its earlier approval records no parts"})`,
    )
    .join(
      "; ",
    )}${items.length > 5 ? `; … ${String(items.length - 5)} more` : ""} — write eval-suites/intent-changes/<workflow>/<id>.intent.yaml, have it signed (agboss eval approve --item intent-change:<workflow>/<id>), then pass --intent <workflow>/<id>`;

/**
 * What the chosen items allow (#1449): one that changes what is right needs `--intent`, `--intent` needs one that does,
 * and an intent change with no scope or one that names an invariant is not signed.
 */
export function requireIntentFits(
  chosen: readonly ItemStatus[],
  found: Analysis,
  semantic: readonly SemanticItem[],
  hasIntent: boolean,
): void {
  if (semantic.length > 0 && !hasIntent)
    throw new CliError(
      "usage",
      "eval.intent-required",
      intentRequiredMessage("eval approve", semantic),
    );
  if (semantic.length === 0 && hasIntent)
    throw usageError(
      "eval approve",
      "usage.option-value",
      "--intent names the intent change a change of what is right is signed under, and no item chosen changes what is right: a signature is never given a made-up intent change",
    );
  for (const one of chosen) {
    const intent = found.intentFiles.intents.get(one.itemId)?.intent;
    const problems = intent === undefined ? [] : scopeProblemsOf(intent);
    if (problems.length > 0)
      throw new CliError(
        "usage",
        "eval.intent-scope",
        `agboss eval approve: ${one.itemId} is not signed: ${problems.join("; ")}`,
      );
  }
}
