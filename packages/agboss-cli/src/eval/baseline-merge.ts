import { EvalTier, type EvalCaseReport, type EvalRunReport } from "@agboss/core/eval";
import { summaryOf } from "@agboss/core/internal";
import { usd } from "@agboss/core/units";
import {
  anchorOf,
  compactCaseOf,
  EVAL_BASELINE_KIND,
  EVAL_BASELINE_SCHEMA_VERSION,
  type BaselineRuntime,
  type BaselineWaiver,
  type CompactBaselineSection,
  type CompactEvalBaseline,
} from "./baseline-compact.js";

/**
 * A baseline written from a run (#864): a `core` run writes the `core` section and leaves `full` as it is —
 * flagging it `pendingRescore` once the suite's policy or a judge no longer is what it was measured
 * against —, a `full` run writes both (its core-tier cases are the `core` section). Nothing the run did not
 * measure is rewritten, so `--tier core --save-baseline` never wipes the full tier's cases.
 */

/** What a save knows besides the run: the surfaces it is measured against, the ratchet's anchor and waivers. */
export interface SaveInputs {
  /** `item id → surface hash` of the suite's policy, its judges and every case in the run. */
  readonly surfaces: Readonly<Record<string, string>>;
  /** What the run was made on besides the surfaces (#863). */
  readonly runtime?: BaselineRuntime | undefined;
  /** The baseline file being replaced; none at the first save. */
  readonly existing?: CompactEvalBaseline | undefined;
  /** The waivers in force that allowed this save to loosen the baseline. */
  readonly waivers?: readonly BaselineWaiver[] | undefined;
  /** The anchor to keep per tier; each tier's own metrics are the anchor at its first save. */
  readonly anchors?: Readonly<Partial<Record<EvalTier, CompactBaselineSection["anchor"]>>>;
}

const isSuiteLevel = (itemId: string): boolean => !itemId.startsWith("case:");

/** The surfaces a section is measured against: the suite's policy and judges, and its own cases'. */
function surfacesOfSection(
  all: Readonly<Record<string, string>>,
  cases: readonly EvalCaseReport[],
  suite: string,
): Record<string, string> {
  const own = new Set(cases.map((found) => `case:${suite}/${found.name}`));
  return Object.fromEntries(
    Object.keys(all)
      .filter((itemId) => isSuiteLevel(itemId) || own.has(itemId))
      .sort()
      .map((itemId) => [itemId, String(all[itemId])]),
  );
}

const sumOf = (values: readonly number[]): number => values.reduce((sum, value) => sum + value, 0);

/** The spend of some cases' runs: the candidate's executions, the judges, both. */
function spendOfCases(cases: readonly EvalCaseReport[]): CompactBaselineSection["spend"] {
  const results = cases.flatMap((found) => found.runResults);
  return {
    executionUsd: usd(sumOf(results.map((one) => one.executionUsd))),
    judgeUsd: usd(sumOf(results.map((one) => one.judgeUsd))),
    totalUsd: usd(sumOf(results.map((one) => one.totalUsd))),
  };
}

/** One section from a run's cases of one tier (all of them for `full`). */
function sectionOf(
  report: EvalRunReport,
  cases: readonly EvalCaseReport[],
  inputs: SaveInputs,
  tier: EvalTier,
): CompactBaselineSection {
  const compact = cases.map((found) => compactCaseOf(found, report.target?.name));
  const anchor = inputs.anchors?.[tier] ?? anchorOf(compact);
  return {
    surfaces: surfacesOfSection(inputs.surfaces, cases, report.suite),
    ...(inputs.runtime === undefined ? {} : { runtime: inputs.runtime }),
    workflow: report.workflow,
    start: report.start,
    configHash: report.configHash,
    runs: report.runs,
    mode: report.mode,
    cascade: report.cascade,
    summary: summaryOf(cases),
    spend: spendOfCases(cases),
    ...(report.profile === undefined ? {} : { profile: report.profile }),
    ...(report.models === undefined ? {} : { models: report.models }),
    ...(report.judges === undefined ? {} : { judges: report.judges }),
    anchor,
    ...(inputs.waivers === undefined || inputs.waivers.length === 0
      ? {}
      : { waivers: inputs.waivers }),
    cases: compact,
  };
}

/** The suite-level surfaces a section recorded that are not what they are now: the policy or a judge moved. */
function movedSuiteLevel(
  section: CompactBaselineSection,
  now: Readonly<Record<string, string>>,
): boolean {
  const ids = new Set([...Object.keys(section.surfaces), ...Object.keys(now)].filter(isSuiteLevel));
  return [...ids].some((id) => section.surfaces[id] !== now[id]);
}

/** The `full` section as a `core` save leaves it, flagged when the suite-level surfaces moved under it. */
function keptFull(
  full: CompactBaselineSection | undefined,
  now: Readonly<Record<string, string>>,
): CompactBaselineSection | undefined {
  if (full === undefined) return undefined;
  return movedSuiteLevel(full, now) ? { ...full, pendingRescore: true } : full;
}

/** The baseline after a save of `report` at `tier`, and the sections the save wrote (a core save leaves the full one as it was). */
export function mergedBaselineOf(
  report: EvalRunReport,
  tier: EvalTier,
  inputs: SaveInputs,
): {
  readonly baseline: CompactEvalBaseline;
  readonly written: readonly (readonly [EvalTier, CompactBaselineSection])[];
} {
  const core = report.cases.filter((found) => (found.tier ?? EvalTier.Core) === EvalTier.Core);
  const coreSection = sectionOf(report, core, inputs, EvalTier.Core);
  const result = (
    sections: CompactEvalBaseline["sections"],
    written: readonly (readonly [EvalTier, CompactBaselineSection])[],
  ): { readonly baseline: CompactEvalBaseline; readonly written: typeof written } => ({
    baseline: {
      kind: EVAL_BASELINE_KIND,
      schemaVersion: EVAL_BASELINE_SCHEMA_VERSION,
      suite: report.suite,
      application: report.application.name,
      ...(report.target === undefined ? {} : { target: report.target }),
      sections,
    },
    written,
  });
  if (tier === EvalTier.Full) {
    const full = sectionOf(report, report.cases, inputs, EvalTier.Full);
    return result({ core: coreSection, full }, [
      [EvalTier.Core, coreSection],
      [EvalTier.Full, full],
    ]);
  }
  return result(
    {
      core: coreSection,
      ...optional("full", keptFull(inputs.existing?.sections.full, inputs.surfaces)),
    },
    [[EvalTier.Core, coreSection]],
  );
}

const optional = <K extends string, V>(key: K, value: V | undefined): Partial<Record<K, V>> =>
  value === undefined ? {} : ({ [key]: value } as Record<K, V>);
