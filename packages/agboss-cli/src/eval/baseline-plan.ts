import { DEFAULT_RATCHET_NOISE_FLOOR, EvalTier, type EvalRunReport } from "@agboss/core/eval";
import { CliError } from "../cli/errors.js";
import type {
  BaselineRuntime,
  CompactBaselineSection,
  CompactEvalBaseline,
} from "./baseline-compact.js";
import { mergedBaselineOf } from "./baseline-merge.js";
import {
  anchorAfter,
  ratchetOf,
  type ActiveWaiver,
  type RatchetFinding,
} from "./baseline-ratchet.js";
import { expiredWaiverFindingsOf, type WaiverLedger } from "./baseline-waivers.js";
import { saveFailureOf } from "./baseline-save.js";

/**
 * What `--save-baseline` will write, or why it will not (#864): the run must be whole and every case passing
 * (`saveFailureOf`), what it was measured over approved (`eval.baseline-unsigned`, exit 7), no loosening past
 * the ratchet that no signed waiver allows (`eval.baseline-loosened`, exit 7), no expired waiver whose loosening is
 * still in the baseline (`eval.waiver-expired`, exit 7). The file written is the merge of the run into the
 * one it replaces: a `core` run leaves the `full` section as it was.
 */

/** What a plan is made from. */
export interface SavePlanInput {
  readonly report: EvalRunReport;
  readonly tier: EvalTier;
  readonly existing: CompactEvalBaseline | undefined;
  readonly surfaces: Readonly<Record<string, string>>;
  /** What the run was made on besides the surfaces (#863). */
  readonly runtime?: BaselineRuntime | undefined;
  /** What the ledger and the registry hold against the surfaces the run measured. */
  readonly blocking: readonly string[];
  readonly ledger: WaiverLedger | undefined;
  readonly waivers: readonly ActiveWaiver[];
  readonly now: Date;
}

const gate = (code: string, message: string): CliError => new CliError("gate", code, message);

const textOf = (found: readonly RatchetFinding[]): string =>
  found.map((one) => `${one.metric}: ${one.message}`).join("; ");

/** The sections a save of `tier` writes, by the name the file keeps them under. */
const writtenSections = (tier: EvalTier): readonly EvalTier[] =>
  tier === EvalTier.Full ? [EvalTier.Core, EvalTier.Full] : [EvalTier.Core];

/** The ratchet's findings over every section the save writes, and the waivers that allowed what they found. */
function ratchetOver(
  merged: CompactEvalBaseline,
  input: SavePlanInput,
): { readonly findings: readonly RatchetFinding[]; readonly used: readonly ActiveWaiver[] } {
  const floor = { ...DEFAULT_RATCHET_NOISE_FLOOR, ...input.report.policy?.ratchetNoiseFloor };
  const results = writtenSections(input.tier).map((name) => {
    const candidate = merged.sections[name];
    if (candidate === undefined) return { findings: [], used: [] };
    return ratchetOf(input.existing?.sections[name], candidate, { floor, waivers: input.waivers });
  });
  const used = new Map(
    results.flatMap((one) => one.used).map((one) => [one.recordId, one] as const),
  );
  return { findings: results.flatMap((one) => one.findings), used: [...used.values()] };
}

/** A section with the anchor the ratchet keeps and the waivers that allowed it. */
function settled(
  stored: CompactBaselineSection | undefined,
  candidate: CompactBaselineSection,
  used: readonly ActiveWaiver[],
): CompactBaselineSection {
  const waivers = used.map(({ recordId, expiresAt }) => ({ recordId, expiresAt }));
  return {
    ...candidate,
    anchor: anchorAfter(stored, candidate, used),
    ...(waivers.length === 0 ? {} : { waivers }),
  };
}

/** The baseline to write, or the failure that stops the save. */
export function planSaveOf(
  input: SavePlanInput,
): { readonly baseline: CompactEvalBaseline } | { readonly failure: CliError } {
  const refused = saveFailureOf(input.report);
  if (refused !== undefined) return { failure: refused };
  if (input.blocking.length > 0)
    return {
      failure: gate(
        "eval.baseline-unsigned",
        `no baseline was saved: ${input.blocking.join("; ")}`,
      ),
    };
  const expired = writtenSections(input.tier).flatMap((name) =>
    expiredWaiverFindingsOf(
      input.ledger,
      input.report.suite,
      input.existing?.sections[name],
      input.now,
    ),
  );
  if (expired.length > 0)
    return {
      failure: gate(
        "eval.waiver-expired",
        `no baseline was saved: ${expired.map((one) => `waiver ${one.recordId} expired ${one.expiredAt} and ${one.metric} is still worse than it recorded`).join("; ")} — restore the baseline, or sign a new waiver`,
      ),
    };
  const merged = mergedBaselineOf(input.report, input.tier, {
    surfaces: input.surfaces,
    runtime: input.runtime,
    existing: input.existing,
  });
  const { findings, used } = ratchetOver(merged, input);
  if (findings.length > 0)
    return {
      failure: gate(
        "eval.baseline-loosened",
        `no baseline was saved: it would be worse than the signed one — ${textOf(findings)} — a signed waiver in eval/approvals.jsonl records the loosening`,
      ),
    };
  const sections = Object.fromEntries(
    writtenSections(input.tier).flatMap((name) => {
      const candidate = merged.sections[name];
      return candidate === undefined
        ? []
        : [[name, settled(input.existing?.sections[name], candidate, used)] as const];
    }),
  );
  return { baseline: { ...merged, sections: { ...merged.sections, ...sections } } };
}
