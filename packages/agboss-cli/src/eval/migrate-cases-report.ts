import {
  ItemState,
  semanticMovesOf,
  type Surface,
  type VerifiedRecord,
} from "@agboss/core/internal";
import type { Analysis } from "./approve-analysis.js";
import { itemOf, type MigratedCase, type MigrateCasesResult } from "./migrate-cases-types.js";
import type { PlannedDataset } from "./migrate-cases-plan.js";
import { RecordChange, type RecordOutcome } from "./migrate-cases-transform.js";

/** What a migration did to the items of the ledger, read from the states before and — once written — after (#1031). */

const stateOf = (analysis: Analysis, item: string): ItemState =>
  analysis.statuses.find((one) => one.itemId === item)?.state ?? ItemState.Draft;

/** The semantic parts that moved between the signed head and the new surface (#1449); none when either is not there. */
function semanticOf(
  head: VerifiedRecord | undefined,
  surface: Surface | undefined,
): readonly string[] | undefined {
  if (head === undefined || surface === undefined) return undefined;
  const moves = semanticMovesOf("case", head.entry.parts, surface.parts);
  return moves === undefined || moves.length === 0 ? undefined : moves;
}

/** The item a record was, the one it is now (a rename), and the states of each. */
function itemsOf(suite: string, one: RecordOutcome, before: Analysis, after: Analysis | undefined) {
  const item = itemOf(suite, one.name);
  const to = one.newName === undefined ? undefined : itemOf(suite, one.newName);
  return {
    item,
    to,
    was: stateOf(before, item),
    now: after === undefined ? undefined : stateOf(after, to ?? item),
  };
}

/** Whether nothing signed covers the item's content now: it was signed and moved, or it is a draft or stale. */
const needsSignature = (was: ItemState, now: ItemState | undefined): boolean =>
  was === ItemState.Approved ||
  was === ItemState.Stale ||
  now === ItemState.Draft ||
  now === ItemState.Stale;

/** One changed record as an item of the ledger. */
function caseOf(
  suite: string,
  one: RecordOutcome & { readonly change: MigratedCase["change"] },
  before: Analysis,
  after: Analysis | undefined,
): MigratedCase {
  const { item, to, was, now } = itemsOf(suite, one, before, after);
  const head = before.statuses.find((entry) => entry.itemId === item)?.heads[0];
  const semantic =
    one.change === RecordChange.Dropped
      ? undefined
      : semanticOf(head, after?.surfaces.get(to ?? item));
  return {
    item,
    change: one.change,
    ...(to === undefined ? {} : { to }),
    fields: one.fields,
    before: was,
    ...(now === undefined ? {} : { after: now }),
    needsSignature: needsSignature(was, now),
    ...(semantic === undefined ? {} : { semantic }),
  };
}

/** Every changed record of the plan as an item, in the order of the datasets. */
export function casesOf(
  planned: readonly PlannedDataset[],
  before: Analysis,
  after: Analysis | undefined,
): readonly MigratedCase[] {
  return planned.flatMap((dataset) =>
    dataset.outcomes.flatMap((one) =>
      one.change === RecordChange.Unchanged
        ? []
        : [caseOf(dataset.suite, { ...one, change: one.change }, before, after)],
    ),
  );
}

const caseLine = (one: MigratedCase): string =>
  `${one.change}: ${one.item}${one.to === undefined ? "" : ` → ${one.to}`} [${one.fields.join(", ")}]${one.semantic === undefined ? "" : ` semantic: ${one.semantic.join(", ")}`}`;

/** What the command says, in words: names and fields, never a value. */
export function linesOf(result: MigrateCasesResult): readonly string[] {
  const verb = result.dryRun ? "would be" : "are";
  const outcome =
    result.cases.length === 0
      ? "nothing to migrate: no record changed"
      : `${String(result.needsSignature)} items ${verb} unsigned until a person signs: agboss eval review, then agboss eval approve (a semantic change needs --intent)`;
  return [
    ...result.datasets.map(
      (one) =>
        `${one.suite}: ${one.dataset}: ${String(one.records - one.unchanged)} of ${String(one.records)} records changed`,
    ),
    ...result.cases.map(caseLine),
    ...result.inlineSuites.map(
      (one) =>
        `not migrated: ${one.suite} has ${String(one.cases)} cases written in its source (${one.nextCommand} first)`,
    ),
    ...result.renames.map(
      (one) =>
        `rename ${one.kind}: ${one.from} → ${one.to}: ${String(one.files.reduce((sum, file) => sum + file.changes, 0))} names in ${String(one.files.length)} files`,
    ),
    outcome,
  ];
}
