import { createHash } from "node:crypto";
import { EvalTier } from "@agboss/core/eval";
import { baselineItemIdOf, ChangeKind, headsOf, type ItemToSign } from "@agboss/core/internal";
import { blank, commandLineOf } from "../cli/command-line.js";
import {
  requiredText,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { usageError } from "../cli/errors.js";
import { analyse, requireHuman, requireRegistry, signAndAppend } from "./approve-analysis.js";
import { defaultBaselinePathOf } from "./baseline.js";
import type { CompactBaselineSection } from "./baseline-compact.js";
import { existingBaselineOf } from "./baseline-save.js";
import { MAX_WAIVER_DAYS, metricsOfSection } from "./baseline-waivers.js";

/**
 * `agboss eval approve --baseline <suite> --until <ISO date> --reason <text> --key <path>` (#864, #1466 AC7): the
 * waiver that lets a baseline loosen for a while. Nobody can write an SSHSIG by hand, so the command reads the
 * suite's baseline, records its anchor's metrics as they stand (`preLooseningMetric`) and signs a
 * `ChangeKind.Waiver` for `baseline:<suite>` that expires at `--until`. The record is the head of its chain, so a
 * newer waiver replaces the one before; after it expires the baseline is expected to be restored.
 */

const TIERS: ReadonlyMap<string, EvalTier> = new Map([
  ["core", EvalTier.Core],
  ["full", EvalTier.Full],
]);

/** The instant of `--until`: an ISO 8601 date or date-time ahead of now and at most `MAX_WAIVER_DAYS` away; a waiver is never open-ended. */
function untilOf(context: CommandContext, now: Date): string {
  const given = requiredText(context.values, "until");
  const at = Date.parse(given);
  // an empty text is no date: it parses to NaN
  if (!Number.isFinite(at) || at <= now.getTime())
    throw usageError(
      "eval approve",
      "usage.option-value",
      `--until needs an ISO 8601 date or date-time ahead of now (2027-01-31 or 2027-01-31T18:00:00Z), got "${given}"`,
    );
  if (at > now.getTime() + MAX_WAIVER_DAYS * 86_400_000)
    throw usageError(
      "eval approve",
      "usage.option-value",
      `--until is more than ${String(MAX_WAIVER_DAYS)} days away: a loosening of a baseline is time-boxed — sign a new waiver when this one runs out`,
    );
  return new Date(at).toISOString();
}

/** The section of the baseline the waiver speaks for: `--tier`, else the full one, else the core one. */
function sectionOf(
  context: CommandContext,
  suite: string,
  file: string,
): { readonly section: CompactBaselineSection; readonly tier: EvalTier } {
  const asked = textOption(context.values, "tier");
  const tier = TIERS.get(String(asked));
  if (asked !== undefined && tier === undefined)
    throw usageError("eval approve", "usage.option-value", "--tier is core or full");
  const baseline = existingBaselineOf(context, file);
  if (baseline === undefined)
    throw usageError(
      "eval approve",
      "usage.option-value",
      `${suite} has no baseline at ${file}: a waiver loosens one that exists (${commandLineOf(
        "eval run",
        [
          ["suite", suite],
          ["save-baseline", true],
        ],
      )} first)`,
    );
  const order = tier === undefined ? [EvalTier.Full, EvalTier.Core] : [tier];
  for (const one of order) {
    const section = baseline.sections[one];
    if (section !== undefined) return { section, tier: one };
  }
  throw usageError(
    "eval approve",
    "usage.option-value",
    `the baseline ${file} has no ${tier ?? "full or core"} section to waive`,
  );
}

/** The anchor of a section as a section: the metrics every case was last signed or first saved at. */
const anchoredOf = (section: CompactBaselineSection): CompactBaselineSection => ({
  ...section,
  cases: section.cases.map((one) => {
    const anchored = section.anchor[one.caseId] ?? one.metrics;
    return anchored === undefined ? one : { ...one, metrics: anchored };
  }),
});

/** `agboss eval approve --baseline <suite> --until <date> --reason <text> --key <path>`. */
export async function approveWaiverCommand(context: CommandContext): Promise<CommandOutcome> {
  const suite = requiredText(context.values, "baseline");
  const reason = textOption(context.values, "reason")?.trim() ?? "";
  if (suite === "" || reason === "")
    throw usageError(
      "eval approve",
      "usage.missing-argument",
      "a waiver names the suite and says why: agboss eval approve --baseline <suite> --until <date> --reason <text> --key <path>",
    );
  const now = new Date();
  const expiresAt = untilOf(context, now);
  const file = defaultBaselinePathOf(context, suite);
  const { section, tier } = sectionOf(context, suite, file);
  const preLooseningMetric = metricsOfSection(anchoredOf(section));
  // the trust files and the key are all it needs of the project: only this suite is read, a broken sibling never stops it
  const found = await analyse({ ...context, values: { ...context.values, suite } });
  const registry = requireRegistry(found.trust, "eval approve");
  requireHuman(
    context,
    found.trust,
    "eval approve",
    commandLineOf("eval approve", [
      ["baseline", suite],
      ["until", expiresAt],
      ["reason", reason],
      ["key", blank("<your hardware key>")],
    ]),
  );
  const itemId = baselineItemIdOf(suite);
  const previous = headsOf(found.trust.ledger?.records ?? new Map()).get(itemId) ?? [];
  const item: ItemToSign = {
    itemId,
    itemKind: "baseline",
    // what the waiver covers: this suite's baseline section at its anchor, until this instant
    surfaceHash: createHash("sha256")
      .update(JSON.stringify({ suite, tier, preLooseningMetric, expiresAt }))
      .digest("hex"),
    previous,
    changeKind: ChangeKind.Waiver,
    reason,
    preLooseningMetric,
    expiresAt,
  };
  const batchId = signAndAppend(context, found, registry, [item], "eval approve");
  context.say(
    `signed a waiver of ${itemId} until ${expiresAt} (${tier} section, metrics as they were: ${JSON.stringify(preLooseningMetric)}) in batch ${batchId} → ${found.trust.paths.ledger}`,
  );
  return {
    result: { waiver: itemId, expiresAt, tier, preLooseningMetric, batchId },
    modified: [found.trust.paths.ledger],
  };
}
