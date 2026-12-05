import { canonicalDigest } from "../../trust/canonical.js";
import { JudgeGateOutcome, type JudgeGateProfile, type JudgeGateReport } from "./gate.js";

/**
 * The Judge Gate's verdict cache (#871, #1453 decision 26): a `Reliable` verdict is kept in
 * `.agboss/eval-cache/` under the judge's surface hash and the profile it was reached on, and reused
 * for `judgeGateTtl`. A judge model that drifts under an unchanged surface is caught when the entry
 * expires — so `protected`, `release` and `schedule` gates run with a ttl of `0`: they neither read nor
 * write the cache. Pure: the files are the caller's.
 */

/** The shape version of an entry; an entry of another one is no hit. */
export const JUDGE_GATE_CACHE_SCHEMA = 1;

/** A cached verdict. Only a reliable one is ever kept: an unreliable or inconclusive gate is run again. */
export interface JudgeGateCacheEntry {
  readonly schema: typeof JUDGE_GATE_CACHE_SCHEMA;
  readonly itemId: string;
  readonly surfaceHash: string;
  /** The digest of the fixtures the verdict was reached on: an entry for other content is no hit. */
  readonly fixturesDigest: string;
  readonly profile: JudgeGateProfile;
  /** ISO 8601 instant the gate reached its verdict. */
  readonly at: string;
  readonly report: JudgeGateReport;
}

/** The file name of an entry: the judge's item, its surface and the profile. */
export const judgeGateCacheKey = (
  itemId: string,
  surfaceHash: string,
  fixturesDigest: string,
  profile: JudgeGateProfile,
): string =>
  `judge-gate-${canonicalDigest({ itemId, surfaceHash, fixturesDigest, profile }).slice(0, 32)}.json`;

/** What an entry must be bound to: the judge, its surface, the fixtures it was verified on and the profile. */
export interface JudgeGateCacheWant {
  readonly itemId: string;
  readonly surfaceHash: string;
  readonly fixturesDigest: string;
  readonly profile: JudgeGateProfile;
}

/** Whether the ttl asks for no cache at all. */
export const isCacheBypassed = (ttlMs: number): boolean => !(ttlMs > 0);

/** The entry for a reliable report, or none: nothing else is worth keeping. */
export function entryOf(
  itemId: string,
  surfaceHash: string,
  fixturesDigest: string,
  report: JudgeGateReport,
  now: Date,
): JudgeGateCacheEntry | undefined {
  return report.outcome === JudgeGateOutcome.Reliable
    ? {
        schema: JUDGE_GATE_CACHE_SCHEMA,
        itemId,
        surfaceHash,
        fixturesDigest,
        profile: report.profile,
        at: now.toISOString(),
        report,
      }
    : undefined;
}

/** Whether an entry is for this surface and profile, and a reliable verdict. */
function isEntryFor(found: Partial<JudgeGateCacheEntry>, want: JudgeGateCacheWant): boolean {
  return (
    found.schema === JUDGE_GATE_CACHE_SCHEMA &&
    found.itemId === want.itemId &&
    found.surfaceHash === want.surfaceHash &&
    found.fixturesDigest === want.fixturesDigest &&
    found.profile === want.profile &&
    found.report?.outcome === JudgeGateOutcome.Reliable
  );
}

/**
 * The report a cached entry still stands for: the entry is for this very surface and profile, was
 * reliable, is no older than `ttlMs` and not from the future. Anything else is no hit (never an error).
 */
export function hitOf(
  entry: unknown,
  want: JudgeGateCacheWant,
  now: Date,
  ttlMs: number,
): JudgeGateReport | undefined {
  if (isCacheBypassed(ttlMs) || typeof entry !== "object" || entry === null) return undefined;
  const found = entry as Partial<JudgeGateCacheEntry>;
  const age = now.getTime() - (typeof found.at === "string" ? Date.parse(found.at) : Number.NaN);
  const isFresh = Number.isFinite(age) && age >= 0 && age <= ttlMs;
  return isFresh && isEntryFor(found, want) ? found.report : undefined;
}

const UNITS: Readonly<Record<string, number>> = {
  s: 1000,
  m: 60_000,
  h: 3_600_000,
  d: 86_400_000,
};

/** `judgeGateTtl` of `gates.yaml` (`24h`, `30m`, `0`) in milliseconds; `undefined` for anything else. */
export function ttlOf(value: unknown): number | undefined {
  if (value === 0 || value === "0") return 0;
  const parsed = typeof value === "string" ? /^(\d+)([smhd])$/.exec(value.trim()) : null;
  const unit = parsed === null ? undefined : UNITS[parsed[2] ?? ""];
  return parsed === null || unit === undefined ? undefined : Number(parsed[1]) * unit;
}

/** The gates that never trust the cache: a silent vendor drift of a judge model must not be masked. */
export enum JudgeGateTrigger {
  PullRequest = "pull-request",
  Protected = "protected",
  Release = "release",
  Schedule = "schedule",
  /** `agboss eval run` by a person, outside any gate. */
  Local = "local",
}

/** The longest a pull request trusts an attested cache: a day, whatever the policy says (#863 part C). */
export const PULL_REQUEST_MAX_TTL_MS = 24 * 60 * 60 * 1000;

/**
 * The ttl a trigger allows: `0` on `protected`, `release` and `schedule`, else the policy's. The cache is read from the
 * working tree, which a change under review can write: only a person's own `local` run may trust it, and a `pull-request`
 * only where an attester signed the files of the cache (`isAttested`, #863 part C: the caller checked the signature
 * against the base branch's registry).
 */
export const effectiveTtlOf = (
  trigger: JudgeGateTrigger,
  policyTtlMs: number,
  isAttested = false,
): number => {
  switch (trigger) {
    case JudgeGateTrigger.PullRequest:
      return isAttested ? Math.min(policyTtlMs, PULL_REQUEST_MAX_TTL_MS) : 0;
    case JudgeGateTrigger.Protected:
    case JudgeGateTrigger.Release:
    case JudgeGateTrigger.Schedule:
      return 0;
    case JudgeGateTrigger.Local:
      return policyTtlMs;
  }
};
