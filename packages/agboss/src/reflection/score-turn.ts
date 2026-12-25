import { randomUUID } from "node:crypto";
import { z } from "zod";
import { keyTextRuleOf } from "../core/errors.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { parsedStoredJson } from "../core/stored-json.js";
import { canonicalDigest } from "../trust/canonical.js";
import { hours } from "../units/index.js";
import {
  ReflectionScoreKeyError,
  type ReflectionScoreReport,
  type ReflectionScoreRequest,
  type ScoringInstance,
} from "./scoring.js";

/**
 * The turn of a `scoreSample` under its caller's key (#1664): the key is claimed before anything is spent, so a request sent again
 * after a lost answer gets the first one's report, or is told that it still runs; one whose instance died goes on with what is left of its limits.
 */

/** How long a key is remembered. */
const KEY_TTL = hours(24);

/** What a scoring spent so far. */
export interface ScoringSpend {
  readonly spentUsd: number;
  readonly spentTokens: number;
}

/** A scoring at work: under a key it says so in the store, without one it says nothing. */
export interface ScoringTurn {
  /** What dead holders of the key had spent. */
  readonly before: ScoringSpend;
  /** Says before the next judge that the work goes on; `false` when another instance took it over. */
  goesOn(spend: ScoringSpend): Promise<boolean>;
  /** Keeps the report for whoever asks again. */
  ended(report: ReflectionScoreReport): Promise<void>;
  /** Leaves the rest to the next request under the key: at once, with what is left of the limits. */
  left(spend: ScoringSpend): Promise<void>;
}

const NO_KEY: ScoringTurn = {
  before: { spentUsd: 0, spentTokens: 0 },
  goesOn: () => Promise.resolve(true),
  ended: () => Promise.resolve(),
  left: () => Promise.resolve(),
};

const count = z.number().int().nonnegative();
const Report = z.object({
  ...{ passed: count, failed: count, noVerdict: count, alreadyClaimed: count, discarded: count },
  spentUsd: z.number().nonnegative(),
  spentTokens: count,
  stoppedBy: z.enum(["spend", "tokens", "unpriced"]).optional(),
});

/** The digest of what was asked, without the key: the same key with another workflow, judge, share, limit or start is refused. */
const requestHashOf = (request: ReflectionScoreRequest): string =>
  canonicalDigest({
    workflow: request.workflow,
    judges:
      request.judges?.map((judge) => (typeof judge === "string" ? judge : judge.name)) ?? null,
    sampleRate: request.sampleRate ?? null,
    maxSpendUsd: request.maxSpendUsd ?? null,
    maxTokens: request.maxTokens ?? null,
    sinceMs: request.sinceMs ?? null,
  });

/** Refuses a key that is no key's text, before anything is read; the message never carries it. */
export function assertScoringKey(key: string | undefined): void {
  const rule = key === undefined ? undefined : keyTextRuleOf(key);
  if (rule !== undefined)
    throw new ConfigError.Option({
      message: `reflection.scoreSample: idempotencyKey is no key (${rule}) — nothing was read or spent`,
    });
}

const microsOf = ({ spentUsd }: ScoringSpend): number => Math.round(spentUsd * 1_000_000);

/** The turn of `request`, or the report the request under its key ended with. */
export async function turnOf(
  { store, clock, assembled }: ScoringInstance,
  request: ReflectionScoreRequest,
): Promise<ScoringTurn | { readonly report: ReflectionScoreReport }> {
  const { tenantId, idempotencyKey } = request;
  if (idempotencyKey === undefined) return NO_KEY;
  const leaseMs = assembled.reflection?.scoring?.leaseMs ?? 0;
  const untilOf = (): Date => new Date(clock.now().getTime() + leaseMs);
  const requestKey = canonicalDigest({ tenantId, idempotencyKey });
  const requestHash = requestHashOf(request);
  const claimId = randomUUID();
  const claimedAt = clock.now();
  const claimed = await store.claimScoreRequest({
    ...{ tenantId, requestKey, requestHash, claimId, claimedAt },
    claimedUntil: untilOf(),
    expiresAt: new Date(claimedAt.getTime() + KEY_TTL),
  });
  if (!claimed.isClaimed) {
    const isSame = claimed.requestHash === requestHash;
    if (!isSame || claimed.report === undefined)
      throw new ReflectionScoreKeyError({ isRunning: isSame });
    return { report: reportOf(claimed.report) };
  }
  const updated = (spend: ScoringSpend, claimedUntil: Date, report?: ReflectionScoreReport) =>
    store.updateScoreRequest({
      ...{ tenantId, requestKey, claimId, claimedUntil },
      ...{ spendMicros: microsOf(spend), tokens: spend.spentTokens },
      report: report === undefined ? undefined : JSON.stringify(report),
    });
  return {
    before: { spentUsd: claimed.spendMicros / 1_000_000, spentTokens: claimed.tokens },
    goesOn: (spend) => updated(spend, untilOf()),
    ended: async (report) => {
      await updated(report, untilOf(), report);
    },
    left: async (spend) => {
      await updated(spend, clock.now());
    },
  };
}

const reportOf = (text: string): ReflectionScoreReport =>
  parsedStoredJson({ what: "reflection score report", text, schema: Report });
