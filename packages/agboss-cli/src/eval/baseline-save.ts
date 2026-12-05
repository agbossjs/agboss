import { existsSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import type { EvalRunReport, EvalTier } from "@agboss/core/eval";
import type { TargetIdentity } from "@agboss/core/internal";
import { textOption, type CommandContext } from "../cli/context.js";
import type { CliError } from "../cli/errors.js";
import { defaultBaselinePathOf } from "./baseline.js";
import { baselineTextOf, type CompactEvalBaseline } from "./baseline-compact.js";
import { trustGateOf } from "./baseline-gate.js";
import { planSaveOf } from "./baseline-plan.js";
import { saveFailureOf } from "./baseline-refusals.js";
import { compactBaselineSchema, issueTextOf } from "./baseline-schema.js";
import { activeWaiversOf } from "./baseline-waivers.js";
import { writeOutputFile } from "./output-file.js";
import { isCompactBaseline } from "./baseline-read.js";
import { runArtifactInvalid } from "./run-artifact.js";
import { runtimeIdentityOf } from "./runtime-identity.js";
import { collectSurfaces } from "./surfaces-cli.js";

export { budgetFailure, isCutShort, saveFailureOf } from "./baseline-refusals.js";

/** What `--save-baseline` writes, and when it refuses (#864). */

/** What a save comes to: the file, the baseline to write or the failure that stops it, and what is worth saying. */
export interface SavePlan {
  readonly file: string;
  readonly baseline?: CompactEvalBaseline;
  readonly failure?: CliError;
  readonly notes: readonly string[];
}

/** The compact baseline already at `file`; none when there is no file or it is a run artifact (which a baseline replaces). */
export function existingBaselineOf(
  context: CommandContext,
  file: string,
): CompactEvalBaseline | undefined {
  const path = resolve(context.io.cwd, file);
  if (!existsSync(path)) return undefined;
  let parsed: unknown;
  try {
    // Stryker disable next-line StringLiteral: with no encoding the file is read as bytes, and `JSON.parse` takes their UTF-8 text: the same text
    parsed = JSON.parse(readFileSync(path, "utf8"));
  } catch {
    throw runArtifactInvalid(file, "not JSON");
  }
  if (!isCompactBaseline(parsed)) return undefined;
  const read = compactBaselineSchema.safeParse(parsed);
  if (!read.success)
    throw runArtifactInvalid(file, `invalid agboss.eval-baseline: ${issueTextOf(read.error)}`);
  return read.data;
}

const targetDigestPart = (
  identity: TargetIdentity | undefined,
): { readonly targetDigest?: string } =>
  identity?.digest === undefined ? {} : { targetDigest: identity.digest };

const applicationDigestPart = (
  digest: string | undefined,
): { readonly applicationDigest?: string } =>
  digest === undefined ? {} : { applicationDigest: digest };

/**
 * What saving the run as the suite's baseline comes to (#864): the run must be whole and passing, the
 * surfaces it measured approved, the baseline no worse than the ratchet allows. `asked` is the file given to
 * `--save-baseline`, the empty text for the suite's own place.
 */
export async function savePlanOf(
  context: CommandContext,
  run: { readonly report: EvalRunReport; readonly tier: EvalTier; readonly asked: string },
): Promise<SavePlan> {
  const { report, tier, asked } = run;
  const file = asked === "" ? defaultBaselinePathOf(context, report.suite) : asked;
  const refused = saveFailureOf(report);
  if (refused !== undefined) return { file, failure: refused, notes: [] };
  const { surfaces, root, projectPolicy, applicationDigestOf, targetIdentityOf } =
    await collectSurfaces(context, {
      suite: report.suite,
    });
  const existing = existingBaselineOf(context, file);
  const gate = trustGateOf(context, root, {
    name: report.suite,
    surfaces,
    ran: report.cases.map((found) => found.name),
    hasBaseline: existing !== undefined,
  });
  const now = new Date();
  const planned = planSaveOf({
    report,
    tier,
    existing,
    surfaces: Object.fromEntries([...surfaces.values()].map((one) => [one.itemId, one.hash])),
    runtime: {
      ...runtimeIdentityOf(root),
      projectPolicy,
      // a suite of one node runs the node alone: its identity is the target's digest (decision 145), a workflow suite's the application's
      ...(report.target === undefined
        ? applicationDigestPart(applicationDigestOf())
        : targetDigestPart(await targetIdentityOf(report.suite))),
    },
    blocking: gate.blocking,
    ledger: gate.ledger,
    waivers: activeWaiversOf(gate.ledger, report.suite, now),
    now,
  });
  return { file, notes: gate.notes, ...planned };
}

/** Writes a plan's baseline; the file. */
export function writeSavedBaseline(context: CommandContext, plan: SavePlan): string | undefined {
  if (plan.baseline === undefined) return undefined;
  writeOutputFile(context, plan.file, baselineTextOf(plan.baseline));
  context.say(`baseline → ${plan.file}`);
  return plan.file;
}

/** The file `--save-baseline` was given: the empty text for the suite's own place; none without the option. */
export const askedSaveOf = (context: CommandContext): string | undefined =>
  textOption(context.values, "save-baseline");
