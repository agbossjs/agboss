import { existsSync } from "node:fs";
import { join } from "node:path";
import {
  attributeFailure,
  ChangeKind,
  ExpectationChange,
  INTENT_CHANGES_DIR,
  ItemState,
  parseLedger,
  semanticMovesOf,
  type CaseAttribution,
  type DraftIntent,
  type ItemStatus,
  type TargetIdentity,
  type VerifiedRecord,
} from "@agboss/core/internal";
import type { CorrelatedProvider, EvalCaseReport, EvalRunReport } from "@agboss/core/eval";
import type { CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { applicationPathOf } from "../cli/application-path.js";
import { affectedReasonsOf } from "./affected.js";
import { analyse, type Analysis } from "./approve-analysis.js";
import { baseRefOf, textAtRef } from "./baseline-presence.js";
import { driftOfFailed } from "./drift-cli.js";
import type { CompactBaselineSection } from "./baseline-compact.js";
import { runtimeIdentityOf } from "./runtime-identity.js";
import { rootOf } from "./surfaces-cli.js";
import { trustPathsOf } from "./trust-store.js";

/**
 * Why a failed approved case failed (#1449): the harness broke or the task moved, said in the run report and never
 * decided by it. The facts are read from what is signed and what is on disk — the ledger, the intent change files,
 * the baseline's section — never from the failing case: a failing case alone infers nothing. A project that signs
 * nothing and has no intent change is not told anything (Day 0).
 */

/** What a failed case's line says. */
export const lineOf = (name: string, found: CaseAttribution): string => {
  const base = `  ${name}: ${found.kind ?? "unattributed"}`;
  const drift = found.intentDriftSuspected;
  return drift === undefined
    ? base
    : `${base}; intentDriftSuspected — ${drift.intentChangeIds.join(", ")} (drafts, nobody signed them) cover its cohort: the right next step may be an intent change rather than a fix; this passes no gate`;
};

/** Whether a section's manifest — what the suite is run on besides its cases — is what the project has now: an unrecorded or moved one is changed. */
export function manifestChangedOf(
  found: Analysis,
  report: EvalRunReport,
  section: CompactBaselineSection | undefined,
  target?: TargetIdentity,
): boolean {
  if (section === undefined) return true;
  const surfaces = Object.fromEntries(
    [...found.surfaces.values()]
      .filter(
        (one) => one.itemId === `suite-policy:${report.suite}` || one.itemId.startsWith("judge:"),
      )
      .map((one) => [one.itemId, one.hash]),
  );
  const recorded = Object.fromEntries(
    Object.entries(section.surfaces).filter(([id]) => !id.startsWith("case:")),
  );
  const application = report.target === undefined ? found.applicationDigestOf() : undefined;
  const reasons = affectedReasonsOf(
    {
      surfaces,
      incomplete: [],
      missing: [],
      runtime: {
        ...runtimeIdentityOf(found.root),
        projectPolicy: found.projectPolicy,
        ...(application === undefined ? {} : { applicationDigest: application }),
        ...(target?.digest === undefined ? {} : { targetDigest: target.digest }),
      },
      ...(target === undefined || target.digest !== undefined
        ? {}
        : { targetUnpinned: Object.keys(target.unpinned) }),
    },
    { kind: "found", section: { ...section, surfaces: recorded } },
  );
  return reasons.some(
    (one) =>
      one.code === "runtime-changed" ||
      one.code === "runtime-unrecorded" ||
      one.code === "target-unpinned" ||
      one.code === "pending-rescore" ||
      (one.code === "surface-changed" && !one.itemId.startsWith("case:")),
  );
}

/** The drafts: intent change files of the workflow that nobody signed. */
export function draftsOf(found: Analysis, workflow: string): readonly DraftIntent[] {
  return [...found.intentFiles.intents]
    .filter(([itemId, one]) => {
      const state = found.statuses.find((status) => status.itemId === itemId)?.state;
      return one.intent.workflow === workflow && (state === ItemState.Draft || state === undefined);
    })
    .map(([itemId, one]) => ({ id: itemId, intent: one.intent }));
}

/** Whether the approval at the head of a case is a rewrite signed under an intent change that the base branch does not hold yet: part of this change set. */
export function isRewriteInThisChange(
  head: VerifiedRecord,
  baseBatches: ReadonlySet<string> | undefined,
): boolean {
  const { entry, batch } = head;
  const underIntent =
    entry.changeKind === ChangeKind.Semantic && entry.intentChangeId !== undefined;
  return underIntent && !baseBatches?.has(batch.batchId);
}

/** What happened to a case's expectation in this change set; none when it is not an approved case. */
export function expectationOf(
  found: Analysis,
  status: ItemStatus,
  baseBatches: ReadonlySet<string> | undefined,
): ExpectationChange | undefined {
  const head = status.heads[0];
  const surface = found.surfaces.get(status.itemId);
  if (head === undefined || surface === undefined) return undefined;
  if (status.state === ItemState.Stale) {
    const moves = semanticMovesOf("case", head.entry.parts, surface.parts);
    return moves?.length === 0 ? ExpectationChange.Unchanged : ExpectationChange.RewrittenUnsigned;
  }
  if (status.state !== ItemState.Approved) return undefined;
  return isRewriteInThisChange(head, baseBatches)
    ? ExpectationChange.RewrittenUnderIntent
    : ExpectationChange.Unchanged;
}

/** The batches the base branch's ledger holds; none without `--base`: every approval then counts as part of the change. */
export function baseBatchesOf(
  context: CommandContext,
  found: Analysis,
  ref: string | undefined,
): ReadonlySet<string> | undefined {
  const text =
    ref === undefined ? undefined : textAtRef(context.io.cwd, ref, found.trust.paths.ledger);
  return text === undefined
    ? undefined
    : new Set(parseLedger(text).batches.map((one) => one.batchId));
}

/** The nodes a failed case runs, when the application says: the draft's `scope.nodes` is held to them (#1589). */
function nodesFor(
  found: Analysis,
  report: EvalRunReport,
  name: string,
): { readonly nodes?: readonly string[] } {
  const nodes = found.nodes.get(`case:${report.suite}/${name}`);
  return nodes === undefined ? {} : { nodes };
}

/** The attribution of each failed approved case of the run, by case name. */
export function attributionsFor(
  found: Analysis,
  report: EvalRunReport,
  section: CompactBaselineSection | undefined,
  baseBatches: ReadonlySet<string> | undefined,
  correlated: readonly CorrelatedProvider[],
  target?: TargetIdentity,
): ReadonlyMap<string, CaseAttribution> {
  const manifestChanged = manifestChangedOf(found, report, section, target);
  const drafts = draftsOf(found, report.workflow.name);
  const out = new Map<string, CaseAttribution>();
  for (const one of report.cases) {
    if (one.passHatK !== false) continue;
    const status = found.statuses.find(
      (entry) => entry.itemId === `case:${report.suite}/${one.name}`,
    );
    const expectation =
      status === undefined ? undefined : expectationOf(found, status, baseBatches);
    if (expectation === undefined) continue;
    out.set(
      one.name,
      attributeFailure({
        manifestChanged,
        drift: driftOfFailed(report, one.name, manifestChanged, correlated),
        expectation,
        cohorts: one.cohorts ?? found.cohorts.get(`case:${report.suite}/${one.name}`) ?? ["*"],
        itemId: `case:${report.suite}/${one.name}`,
        ...nodesFor(found, report, one.name),
        drafts,
      }),
    );
  }
  return out;
}

/** Whether the project signs anything or has an intent change: the places this is told. */
export function isTold(context: CommandContext): boolean {
  const root = rootOf(context, applicationPathOf(context).file);
  const paths = trustPathsOf(context, root);
  return (
    existsSync(paths.signers) ||
    existsSync(paths.ledger) ||
    existsSync(join(root, INTENT_CHANGES_DIR))
  );
}

/** The run with each failed approved case's attribution in its report, and the lines that say so; the run untouched when nothing failed or nothing is signed. */
export async function attributedOf(
  context: CommandContext,
  report: EvalRunReport,
  section: CompactBaselineSection | undefined,
  correlated: readonly CorrelatedProvider[] = [],
): Promise<{ readonly report: EvalRunReport; readonly lines: readonly string[] }> {
  if (!report.cases.some((one) => one.passHatK === false) || !isTold(context))
    return { report, lines: [] };
  let found: Analysis;
  try {
    found = await analyse(context, "eval run");
  } catch (error) {
    // a surface that cannot be hashed fails the commands that need it, not a run
    if (error instanceof CliError && error.code === "eval.surface-uncanonical")
      return { report, lines: [`failures not attributed: ${error.message}`] };
    throw error;
  }
  const ref = baseRefOf(context, "eval run");
  const attributions = attributionsFor(
    found,
    report,
    section,
    baseBatchesOf(context, found, ref),
    correlated,
    report.target === undefined ? undefined : await found.targetIdentityOf(report.suite),
  );
  if (attributions.size === 0) return { report, lines: [] };
  const cases = report.cases.map((one): EvalCaseReport => {
    const attribution = attributions.get(one.name);
    return attribution === undefined ? one : { ...one, attribution };
  });
  return {
    report: { ...report, cases },
    lines: ["failed approved cases:", ...[...attributions].map(([name, one]) => lineOf(name, one))],
  };
}
