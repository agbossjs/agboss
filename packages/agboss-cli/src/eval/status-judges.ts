import { existsSync, readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import {
  canonicalDigest,
  checkEvalSuite,
  itemIdOf,
  judgeGateCacheHitOf,
  JudgeGateTrigger,
  judgeGateCacheKey,
  modelJudgesOf,
  type FoundEvalSuite,
  type JudgeGateCacheWant,
  type Surface,
} from "@agboss/core/internal";
import { EvalTier, JudgeFixtureKind, JudgeGateProfile } from "@agboss/core/eval";
import type { Class } from "@agboss/core";
import type { CommandContext } from "../cli/context.js";
import type { Analysis } from "./approve-analysis.js";
import { baselineSourceOf } from "./affected-baseline.js";
import { fixturesFileOf } from "./judge-gate-fixtures.js";
import { ttlOf } from "./judge-gate-cli.js";

/**
 * The judges of `agboss eval status` (#863, decision 142): per model judge, what the project's own files say of it, at $0 and
 * offline — its fixtures and ledger state, the Judge Gate's verdict in `.agboss/eval-cache/`, the people's labels, and
 * whether the baselines were measured against the judge as it is now (so the next step can be `eval rescore-baseline`).
 */

/** How a judge's baselines stand against the judge now. */
export type JudgeBaselineFreshness = "fresh" | "changed" | "pending-rescore" | "missing";

/** The Judge Gate's verdict for the judge's current surface and fixtures. */
export interface JudgeGateStatus {
  readonly status: "cached" | "missing" | "expired";
  readonly recordedAt?: string;
  readonly profile?: string;
  readonly kappa?: number;
  readonly tpr?: number;
  readonly tnr?: number;
}

/** One model judge of the application. */
export interface StatusJudge {
  readonly judge: string;
  readonly suites: readonly string[];
  /** The ledger's state of `judge:<Name>`; `unknown` where the project signs nothing yet. */
  readonly ledger: string;
  readonly fixtures: {
    readonly mustPass: number;
    readonly mustFail: number;
    readonly adversarial: number;
    readonly drafts: number;
    /** The fixtures file could not be read. */
    readonly isUnreadable: boolean;
  };
  readonly gate: JudgeGateStatus;
  /** People's labels of its suites: lines of `eval/labels/<suite>.jsonl`. */
  readonly labels: number;
  readonly baseline: JudgeBaselineFreshness;
}

const linesIn = (file: string): number =>
  existsSync(file)
    ? readFileSync(file, "utf8")
        .split("\n")
        .filter((line) => line.trim() !== "").length
    : 0;

export function fixturesOf(suiteFile: string, judge: string): StatusJudge["fixtures"] {
  const drafts = linesIn(join(dirname(suiteFile), "judges", `${judge}.fixture-drafts.jsonl`));
  try {
    const { fixtures } = fixturesFileOf(suiteFile, judge);
    const count = (kind: JudgeFixtureKind): number =>
      fixtures.filter((one) => one.kind === kind).length;
    return {
      mustPass: count(JudgeFixtureKind.MustPass),
      mustFail: count(JudgeFixtureKind.MustFail),
      adversarial: count(JudgeFixtureKind.Adversarial),
      drafts,
      isUnreadable: false,
    };
  } catch {
    return { mustPass: 0, mustFail: 0, adversarial: 0, drafts, isUnreadable: true };
  }
}

/** The verdict one cache file holds for `wanted`, held to the ttl; none where it is no entry of this judge, surface and fixtures. */
function entryStatusOf(
  file: string,
  wanted: JudgeGateCacheWant,
  ttlMs: number,
  now: Date,
): JudgeGateStatus | undefined {
  try {
    const entry: unknown = JSON.parse(readFileSync(file, "utf8"));
    const report = judgeGateCacheHitOf(entry, wanted, now, Number.MAX_SAFE_INTEGER);
    if (report === undefined) return undefined;
    const { at } = entry as { at: string };
    return {
      status: now.getTime() - Date.parse(at) <= ttlMs ? "cached" : "expired",
      recordedAt: at,
      profile: wanted.profile,
      ...(report.kappa === undefined ? {} : { kappa: report.kappa }),
      ...(report.tpr === undefined ? {} : { tpr: report.tpr.rate }),
      ...(report.tnr === undefined ? {} : { tnr: report.tnr.rate }),
    };
  } catch {
    return undefined;
  }
}

/** The verdict cache's entry for the judge on either profile, held to the policy's ttl. */
function gateOf(
  context: CommandContext,
  root: string,
  want: {
    readonly surface: Surface | undefined;
    readonly suiteFile: string;
    readonly judge: string;
  },
): JudgeGateStatus {
  const { surface } = want;
  if (surface === undefined) return { status: "missing" };
  const itemId = itemIdOf.judge(want.judge);
  let fixturesDigest: string;
  try {
    fixturesDigest = canonicalDigest(fixturesFileOf(want.suiteFile, want.judge).fixtures);
  } catch {
    return { status: "missing" };
  }
  const ttlMs = ttlOf(context, root, JudgeGateTrigger.Local);
  for (const profile of [JudgeGateProfile.Strict, JudgeGateProfile.Bootstrap]) {
    const wanted = { itemId, surfaceHash: surface.hash, fixturesDigest, profile };
    const file = join(
      root,
      ".agboss",
      "eval-cache",
      judgeGateCacheKey(itemId, surface.hash, fixturesDigest, profile),
    );
    const found = existsSync(file) ? entryStatusOf(file, wanted, ttlMs, new Date()) : undefined;
    if (found !== undefined) return found;
  }
  return { status: "missing" };
}

/** Whether the suites' full baselines were measured against the judge as it is now. */
function baselineOf(
  context: CommandContext,
  suites: readonly string[],
  surface: Surface | undefined,
  judge: string,
): JudgeBaselineFreshness {
  let result: JudgeBaselineFreshness = "fresh";
  for (const suite of suites) {
    const { standing } = baselineSourceOf(context, suite, EvalTier.Full, undefined);
    if (standing.kind !== "found") return "missing";
    const recorded = standing.section.surfaces[itemIdOf.judge(judge)];
    if (recorded !== surface?.hash) return "changed";
    if (standing.section.pendingRescore === true) result = "pending-rescore";
  }
  return result;
}

/** Every model judge of the application's suites, by name. */
export function judgesOf(
  context: CommandContext,
  application: Class,
  found: readonly FoundEvalSuite[],
  analysis: Pick<Analysis, "root" | "statuses" | "surfaces">,
): readonly StatusJudge[] {
  const used = new Map<string, FoundEvalSuite[]>();
  for (const one of found)
    for (const { meta } of modelJudgesOf(checkEvalSuite(application, one.suite)))
      used.set(meta.name, [...(used.get(meta.name) ?? []), one]);
  return [...used.keys()].sort().map((judge) => {
    const suites = used.get(judge) ?? [];
    const first = suites[0];
    const surface = analysis.surfaces.get(itemIdOf.judge(judge));
    const names = suites.map((one) => one.name);
    const suiteFile = first?.file ?? "";
    return {
      judge,
      suites: names,
      ledger:
        analysis.statuses.find((one) => one.itemId === itemIdOf.judge(judge))?.state ?? "unknown",
      fixtures: fixturesOf(suiteFile, judge),
      gate: gateOf(context, analysis.root, { surface, suiteFile, judge }),
      labels: names.reduce(
        (sum, suite) => sum + linesIn(join(analysis.root, "eval", "labels", `${suite}.jsonl`)),
        0,
      ),
      baseline: baselineOf(context, names, surface, judge),
    };
  });
}
