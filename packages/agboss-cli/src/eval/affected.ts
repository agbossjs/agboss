import { JudgeGateTrigger, unmatchedSurfaces, type BoundMismatch } from "@agboss/core/internal";
import type { BaselineRuntime, CompactBaselineSection } from "./baseline-compact.js";

/**
 * Which suites a change can have touched (#863): the decision of `eval run --affected` and `eval plan
 * --affected`, made from what is on disk and nothing else — no model is called. A suite is UNAFFECTED only when
 * every one of these holds, and a reason is given for each that does not (fail safe: what the analyzer cannot
 * prove unchanged runs):
 *
 * - its baseline (at the ref asked, else on disk) has a section for the tier of the run;
 * - the surfaces that section was measured against are exactly the surfaces now — the suite's policy, its judges,
 *   its cases;
 * - what the suite runs is what it ran: a workflow suite's application and a node suite's target (its code, tools,
 *   knowledge bases, prompt and model — `targetDigest`, decision 145) are recorded in the section's runtime, not in a
 *   surface a person signs, so a change of the system under test asks no signature (decision 123);
 * - the section is not waiting for a rescore, and was made on the `@agboss/core`, the lockfile and the project
 *   policy (`gates.yaml`, scripts, test-runner config, the compiler options that change what runs: a tsconfig
 *   change invalidates every suite, decision 80) the project has now;
 * - the analyzer saw every symbol the code of those surfaces uses: no dynamic `import()` hides one, and no
 *   component is a class the project's files do not reach.
 */

/** Why a suite is affected; a JSON-friendly union, `code` first (`eval plan --json`). */
export type AffectedReason =
  | { readonly code: "no-baseline"; readonly tier: string }
  | { readonly code: "baseline-unreadable"; readonly message: string }
  | { readonly code: "pending-rescore" }
  | { readonly code: "baseline-modified" }
  | { readonly code: "surface-changed"; readonly itemId: string; readonly change: BoundMismatch }
  | { readonly code: "surface-unhashable"; readonly message: string }
  | { readonly code: "closure-incomplete"; readonly classes: readonly string[] }
  | { readonly code: "closure-missing"; readonly classes: readonly string[] }
  | { readonly code: "runtime-unrecorded" }
  | { readonly code: "target-unpinned"; readonly parts: readonly string[] }
  | {
      readonly code: "runtime-changed";
      readonly part: keyof BaselineRuntime;
      readonly recorded: string | undefined;
      readonly current: string | undefined;
    };

/** What the suite is NOW. */
export interface SuiteStanding {
  /** `item id → hash` of the suite's policy and judges, and the cases of the tier. */
  readonly surfaces: Readonly<Record<string, string>>;
  /** Set instead of `surfaces` when a surface cannot be hashed. */
  readonly unhashable?: string;
  /** The classes the surfaces asked a digest for, by how far the analyzer vouches for them. */
  readonly incomplete: readonly string[];
  readonly missing: readonly string[];
  readonly runtime: BaselineRuntime;
  /** A node suite whose target has no digest: the parts that cannot be established (decision 145); the suite is always affected. */
  readonly targetUnpinned?: readonly string[];
}

/** What the baseline says of the suite. */
export type BaselineStanding =
  | { readonly kind: "none"; readonly tier: string }
  | { readonly kind: "unreadable"; readonly message: string }
  | { readonly kind: "found"; readonly section: CompactBaselineSection };

/** Whether `--affected` selects at all for a trigger: protected, release and schedule runs are whole (decision 40 of #1453). */
export const isAffectedIgnoredBy = (trigger: JudgeGateTrigger): boolean =>
  trigger === JudgeGateTrigger.Protected ||
  trigger === JudgeGateTrigger.Release ||
  trigger === JudgeGateTrigger.Schedule;

const RUNTIME_PARTS: readonly (keyof BaselineRuntime)[] = [
  "coreVersion",
  "lockfileDigest",
  "projectPolicy",
  "applicationDigest",
  "targetDigest",
];

function runtimeReasonsOf(
  recorded: BaselineRuntime | undefined,
  current: BaselineRuntime,
): readonly AffectedReason[] {
  if (recorded === undefined) return [{ code: "runtime-unrecorded" }];
  return RUNTIME_PARTS.filter((part) => recorded[part] !== current[part]).map((part) => ({
    code: "runtime-changed",
    part,
    recorded: recorded[part],
    current: current[part],
  }));
}

/** What the suite is now says by itself: a surface that cannot be hashed, code the analyzer cannot vouch for, a target that cannot be pinned. */
function standingReasonsOf(now: SuiteStanding): readonly AffectedReason[] {
  const reasons: AffectedReason[] = [];
  if (now.unhashable !== undefined)
    reasons.push({ code: "surface-unhashable", message: now.unhashable });
  if (now.incomplete.length > 0)
    reasons.push({ code: "closure-incomplete", classes: [...now.incomplete].sort() });
  if (now.missing.length > 0)
    reasons.push({ code: "closure-missing", classes: [...now.missing].sort() });
  if (now.targetUnpinned !== undefined && now.targetUnpinned.length > 0)
    reasons.push({ code: "target-unpinned", parts: [...now.targetUnpinned].sort() });
  return reasons;
}

/** The reasons a suite is affected; none = proven unchanged. */
export function affectedReasonsOf(
  now: SuiteStanding,
  baseline: BaselineStanding,
): readonly AffectedReason[] {
  const reasons = [...standingReasonsOf(now)];
  if (baseline.kind === "none") return [...reasons, { code: "no-baseline", tier: baseline.tier }];
  if (baseline.kind === "unreadable")
    return [...reasons, { code: "baseline-unreadable", message: baseline.message }];
  const { section } = baseline;
  if (section.pendingRescore === true) reasons.push({ code: "pending-rescore" });
  if (now.unhashable === undefined)
    for (const one of unmatchedSurfaces(section.surfaces, now.surfaces))
      reasons.push({ code: "surface-changed", itemId: one.itemId, change: one.reason });
  reasons.push(...runtimeReasonsOf(section.runtime, now.runtime));
  return reasons;
}

type Sentences = {
  readonly [K in AffectedReason["code"]]: (reason: Extract<AffectedReason, { code: K }>) => string;
};

const SENTENCES: Sentences = {
  "no-baseline": (reason) => `it has no ${reason.tier} baseline`,
  "baseline-unreadable": (reason) => `its baseline cannot be read: ${reason.message}`,
  "baseline-modified": () => "its baseline in the working tree is not the one at the base ref",
  "pending-rescore": () => "its baseline waits for a rescore",
  "surface-changed": (reason) => `${reason.itemId} ${reason.change}`,
  "surface-unhashable": (reason) => `a surface cannot be hashed: ${reason.message}`,
  "closure-incomplete": (reason) =>
    `the analyzer cannot see all the code of ${reason.classes.join(", ")} (a dynamic import)`,
  "closure-missing": (reason) => `the project's files do not reach ${reason.classes.join(", ")}`,
  "target-unpinned": (reason) =>
    `the target of the suite cannot be pinned (${reason.parts.join(", ")})`,
  "runtime-unrecorded": () => "its baseline records no core version or lockfile digest",
  "runtime-changed": (reason) => `${reason.part} changed`,
};

const sentence = (reason: AffectedReason): string =>
  (SENTENCES[reason.code] as (found: AffectedReason) => string)(reason);

/** One line of the reasons, for a person. */
export const reasonsLineOf = (reasons: readonly AffectedReason[]): string =>
  reasons.map(sentence).join("; ");
