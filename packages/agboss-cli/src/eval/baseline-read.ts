import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  EVAL_RUN_KIND,
  EVAL_RUN_SCHEMA_VERSION,
  EvalTier,
  type EvalCaseReport,
  type EvalRunReport,
} from "@agboss/core/eval";
import type { CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import {
  EVAL_BASELINE_KIND,
  type CompactBaselineCase,
  type CompactBaselineSection,
  type CompactEvalBaseline,
} from "./baseline-compact.js";
import { compactBaselineSchema, issueTextOf } from "./baseline-schema.js";
import { readRunArtifact, runArtifactInvalid } from "./run-artifact.js";

/**
 * A baseline file read back (#396, #864): a compact baseline — its section for the tier of the run, as the
 * run it measured — or a full run artifact (the `--report` of a run of `main`).
 */

/** What a baseline file is read as: the run to compare with, and for a compact one the file and the section. */
export interface BaselineRead {
  readonly report: EvalRunReport;
  readonly compact?: {
    readonly raw: CompactEvalBaseline;
    /** The section the report was made of; none when the tier has none to compare with. */
    readonly section: CompactBaselineSection;
    readonly tier: EvalTier;
  };
}

/** Whether a parsed value is a compact baseline by its marker. */
export const isCompactBaseline = (value: unknown): boolean =>
  (value as { readonly kind?: unknown } | null | undefined)?.kind === EVAL_BASELINE_KIND;

function caseOf(one: CompactBaselineCase): EvalCaseReport {
  return {
    name: one.caseId,
    caseHash: one.caseHash,
    planned: one.planned,
    executed: one.executed,
    passed: one.passed,
    failed: one.failed,
    skipped: one.skipped,
    ...(one.stopReason === undefined ? {} : { stopReason: one.stopReason }),
    passAtK: one.passAtK,
    passHatK: one.passHatK,
    isUnstable: one.flaky,
    runResults: [],
    tier: one.tier,
    cohorts: one.cohorts,
    ...(one.isInvariant === true ? { isInvariant: true } : {}),
    ...(one.metrics === undefined ? {} : { metrics: one.metrics }),
  };
}

/** The section a run of `tier` is compared with: its own, else the other one narrowed to the run's cases. */
export function sectionFor(
  raw: CompactEvalBaseline,
  tier: EvalTier,
):
  | { readonly section: CompactBaselineSection; readonly cases: readonly CompactBaselineCase[] }
  | undefined {
  const own = raw.sections[tier];
  if (own !== undefined) return { section: own, cases: own.cases };
  // a tier with no section of its own is stood for by the other: a missing core by the full one narrowed to its core cases, a missing full (so a full run) by the core
  const { full, core } = raw.sections;
  if (full !== undefined)
    return { section: full, cases: full.cases.filter((one) => one.tier === EvalTier.Core) };
  return core === undefined ? undefined : { section: core, cases: core.cases };
}

function readCompactBaseline(file: string, raw: unknown, tier: EvalTier): BaselineRead {
  const parsed = compactBaselineSchema.safeParse(raw);
  if (!parsed.success)
    throw runArtifactInvalid(file, `invalid ${EVAL_BASELINE_KIND}: ${issueTextOf(parsed.error)}`);
  const baseline = parsed.data;
  const found = sectionFor(baseline, tier);
  if (found === undefined) throw runArtifactInvalid(file, `${EVAL_BASELINE_KIND} with no section`);
  const { section, cases } = found;
  const report: EvalRunReport = {
    kind: EVAL_RUN_KIND,
    schemaVersion: EVAL_RUN_SCHEMA_VERSION,
    suite: baseline.suite,
    application: { name: baseline.application, version: "" },
    workflow: section.workflow,
    configHash: section.configHash,
    start: section.start,
    ...(baseline.target === undefined ? {} : { target: baseline.target }),
    runs: section.runs,
    mode: section.mode,
    cascade: section.cascade,
    // a baseline keeps no time: a comparison with one says none
    startedAt: new Date(0),
    endedAt: new Date(0),
    cases: cases.map(caseOf),
    summary: section.summary,
    spend: section.spend,
    ...(section.profile === undefined ? {} : { profile: section.profile }),
    ...(section.models === undefined ? {} : { models: section.models }),
    ...(section.judges === undefined ? {} : { judges: section.judges }),
  };
  return { report, compact: { raw: baseline, section, tier } };
}

/** The file at `path` as a baseline: parsed once, read as a compact baseline or as a run artifact. */
export function readBaselineOrRun(
  context: CommandContext,
  path: string,
  tier: EvalTier,
): BaselineRead {
  const full = resolve(context.io.cwd, path);
  let text: string;
  try {
    // Stryker disable next-line StringLiteral: with no encoding the file is read as bytes, and `JSON.parse` takes their UTF-8 text: the same text
    text = readFileSync(full, "utf8");
  } catch {
    throw new CliError("usage", "eval.run-not-found", `no run artifact at ${path}`);
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(text);
    // Stryker disable next-line BlockStatement: a file that is not JSON is judged again, in the same words, by the artifact reader below
  } catch {
    throw runArtifactInvalid(path, "not JSON");
  }
  if (isCompactBaseline(parsed)) return readCompactBaseline(path, parsed, tier);
  return { report: readRunArtifact(context, path) };
}
