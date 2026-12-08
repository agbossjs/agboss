import {
  canonicalJson,
  caseIdOf,
  ItemState,
  semanticMovesOf,
  sha256Hex,
  type HoldoutBundle,
  type HoldoutCase,
} from "@agboss/core/internal";
import { RecordChange, type RecordOutcome } from "./migrate-cases-transform.js";
import {
  itemOf,
  type MigratedCase,
  type MigratedRename,
  type MigrateCasesResult,
} from "./migrate-cases-types.js";

/**
 * Opaque `h-…` case/semantic reporting and human output lines for `agboss eval migrate-cases --holdout-only`
 * (#1031 AC2, decisions 134 and 147, composed with #1468).
 */

interface PairedOutcome {
  readonly beforeCase: HoldoutCase;
  readonly outcome: RecordOutcome;
}

export interface PlannedHoldout {
  readonly suite: string;
  readonly holdoutReference: string;
  readonly pairs: readonly PairedOutcome[];
  readonly kept: readonly Readonly<Record<string, unknown>>[];
  readonly nextBundle: HoldoutBundle;
}

function partsOfRecord(
  record: Readonly<Record<string, unknown>>,
): Readonly<Record<string, string>> {
  const parts: Record<string, string> = {};
  for (const [key, value] of Object.entries(record))
    if (value !== undefined && value !== null) parts[key] = canonicalJson(value);
  if (Array.isArray(record.turns)) {
    const pauses = record.turns.map((turn): unknown => Reflect.get(Object(turn), "pauses"));
    if (pauses.some((one) => one !== undefined))
      parts.pauses = canonicalJson([parts.pauses, pauses]);
    const turnTools = record.turns.map((turn): unknown => Reflect.get(Object(turn), "tools"));
    if (turnTools.some((one) => one !== undefined)) parts.turnTools = canonicalJson(turnTools);
  }
  return parts;
}

function semanticOfRecords(
  before: Readonly<Record<string, unknown>>,
  after: Readonly<Record<string, unknown>> | undefined,
): readonly string[] | undefined {
  const moves = semanticMovesOf(
    "case",
    partsOfRecord(before),
    after === undefined ? undefined : partsOfRecord(after),
  );
  return moves === undefined || moves.length === 0 ? undefined : moves;
}

function afterStateOf(change: MigratedCase["change"]): ItemState {
  switch (change) {
    case RecordChange.Rewritten:
      return ItemState.Stale;
    case RecordChange.Renamed:
      return ItemState.Draft;
    case RecordChange.Dropped:
      return ItemState.Orphaned;
  }
}

function holdoutCaseOf(
  suite: string,
  beforeCase: HoldoutCase,
  outcome: RecordOutcome & { readonly change: MigratedCase["change"] },
  dryRun: boolean,
): MigratedCase {
  const to =
    outcome.change === RecordChange.Renamed
      ? itemOf(suite, caseIdOf(sha256Hex(canonicalJson(outcome.record))))
      : undefined;
  const semantic = semanticOfRecords(beforeCase.record, outcome.record);
  return {
    item: itemOf(suite, beforeCase.id),
    change: outcome.change,
    ...(to === undefined ? {} : { to }),
    fields: outcome.fields,
    before: ItemState.Approved,
    ...(dryRun ? {} : { after: afterStateOf(outcome.change) }),
    needsSignature: true,
    ...(semantic === undefined ? {} : { semantic }),
  };
}

function holdoutCasesOf(
  planned: readonly PlannedHoldout[],
  dryRun: boolean,
): readonly MigratedCase[] {
  return planned.flatMap((dataset) =>
    dataset.pairs.flatMap(({ beforeCase, outcome }) =>
      outcome.change === RecordChange.Unchanged
        ? []
        : [
            holdoutCaseOf(
              dataset.suite,
              beforeCase,
              { ...outcome, change: outcome.change },
              dryRun,
            ),
          ],
    ),
  );
}

/** Assembles `MigrateCasesResult` strictly from opaque `h-…` ids, counts and top-level field names. */
export function holdoutResultOf(
  dryRun: boolean,
  planned: readonly PlannedHoldout[],
  renames: readonly MigratedRename[],
): MigrateCasesResult {
  const cases = holdoutCasesOf(planned, dryRun);
  return {
    dryRun,
    datasets: planned.map((one) => ({
      suite: one.suite,
      dataset: one.holdoutReference,
      records: one.pairs.length,
      unchanged: one.pairs.filter((pair) => pair.outcome.change === RecordChange.Unchanged).length,
      written: !dryRun,
    })),
    cases,
    inlineSuites: [],
    renames,
    needsSignature: cases.length,
    approvalsUntouched: true,
  };
}

/** Human lines printed for `--holdout-only`: opaque ids and field names only, pointing to `agboss holdout rotate --replace`. */
export function holdoutLinesOf(result: MigrateCasesResult): readonly string[] {
  const summary =
    result.cases.length === 0 && result.dryRun
      ? "nothing to migrate: no hidden record changed"
      : result.dryRun
        ? `${String(result.needsSignature)} hidden items would be migrated (unsigned): re-run with --out <file>, then publish with agboss holdout rotate --replace`
        : `wrote unsigned migrated holdout (${String(result.needsSignature)} changed): publish and sign with agboss holdout rotate --replace`;
  return [
    ...result.datasets.map(
      (one) =>
        `${one.suite}: ${one.dataset}: ${String(one.records - one.unchanged)} of ${String(one.records)} records changed`,
    ),
    ...result.cases.map(
      (one) =>
        `${one.change}: ${one.item}${one.to === undefined ? "" : ` → ${one.to}`} [${one.fields.join(", ")}]${one.semantic === undefined ? "" : ` semantic: ${one.semantic.join(", ")}`}`,
    ),
    ...result.renames.map((one) => `rename ${one.kind}: ${one.from} → ${one.to}`),
    summary,
  ];
}
