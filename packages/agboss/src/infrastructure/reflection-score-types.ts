import type { ReflectionBucketDelta } from "./reflection-rollup-types.js";

/**
 * What the rollup store keeps of a kept run that a judge scores (#1664, `ReflectionService.scoreSample`): one row per run and
 * judge, written before the judge's model is called, so two instances never pay for one verdict. Ids, a digest and numbers only.
 */

/** One run as one judge scores it. */
export interface ReflectionScoreKey {
  readonly tenantId: string;
  readonly rootExecutionId: string;
  /** The digest of the judge: its name, its model and its criteria. A changed judge scores the run anew. */
  readonly judgeHash: string;
}

/** Who asks to score the run, and until when nobody else may. */
export interface ReflectionScoreClaim extends ReflectionScoreKey {
  /** Names this claim: only its holder settles it, or claims again under it to keep the run longer. */
  readonly claimId: string;
  /** The run's thread and its owner: what an erasure finds the row by. */
  readonly threadId: string;
  readonly ownerId?: string | undefined;
  readonly claimedAt: Date;
  /** From then on another may take the claim over: whoever held it is taken for dead. */
  readonly claimedUntil: Date;
  /** When the sweep removes the row; not before `claimedUntil`. */
  readonly expiresAt: Date;
}

/** `claimed`: somebody is scoring it, or died doing so; `scored`: the judge gave its verdict; `failed`: it cost and gave none. */
export type ReflectionScoreState = "claimed" | "scored" | "failed";

/** What a claim came to. */
export type ReflectionScoreClaimed =
  | {
      readonly isClaimed: true;
      /** The claims before this one whose holder never settled: each may have paid for a verdict nobody has. */
      readonly lostAttempts: number;
    }
  | { readonly isClaimed: false; readonly state: ReflectionScoreState };

/** What the holder of a claim made of it. */
export interface ReflectionScoreSettlement extends ReflectionScoreKey {
  readonly claimId: string;
  /** `released`: nobody said that anything was spent; the row goes, and the run can be claimed again. */
  readonly state: "scored" | "failed" | "released";
  /** The verdict; with `scored` only. */
  readonly passed?: boolean | undefined;
  readonly spendMicros: number;
  readonly tokens: number;
  /** What it adds to the run's bucket, in the same step: the judge's cost, and with `scored` the verdict. */
  readonly delta?: ReflectionBucketDelta | undefined;
}

/** The row as a store keeps it. */
export interface ReflectionScoreRow extends ReflectionScoreClaim {
  readonly state: ReflectionScoreState;
  /** How many claimed it, the holder included. */
  readonly attempts: number;
  readonly passed?: boolean | undefined;
  readonly spendMicros: number;
  readonly tokens: number;
}

/**
 * A `scoreSample` made under its caller's key (`idempotencyKey`): one row per key, so a request sent again after a lost answer is
 * answered with what the first came to and pays for nothing. Digests, numbers and a report of counts: no person's data.
 */
export interface ReflectionScoreRequestClaim {
  readonly tenantId: string;
  /** The digest of the caller's key. */
  readonly requestKey: string;
  /** The digest of what was asked: the same key with another is another request, never this one's. */
  readonly requestHash: string;
  /** Names this claim: only its holder updates the row. Never given twice. */
  readonly claimId: string;
  readonly claimedAt: Date;
  /** From then on the same request may take the row over: whoever held it is taken for dead. */
  readonly claimedUntil: Date;
  /** When the sweep removes the row, and the key is free; not before `claimedUntil`. */
  readonly expiresAt: Date;
}

/** What the claim of a key came to. */
export type ReflectionScoreRequestClaimed =
  | {
      readonly isClaimed: true;
      /** What the holders before this one had spent when they last said so: the limits count it. */
      readonly spendMicros: number;
      readonly tokens: number;
    }
  | {
      readonly isClaimed: false;
      /** Of the request the row is of. */
      readonly requestHash: string;
      /** The report it ended with; absent while it runs. */
      readonly report?: string | undefined;
    };

/** What the holder of a key says: that it is alive and what it spent so far, or with a `report` that it ended. */
export interface ReflectionScoreRequestUpdate {
  readonly tenantId: string;
  readonly requestKey: string;
  readonly claimId: string;
  readonly claimedUntil: Date;
  /** The whole spend under the key, that of the holders before included. */
  readonly spendMicros: number;
  readonly tokens: number;
  readonly report?: string | undefined;
}

/** The row of a key as a store keeps it. */
export type ReflectionScoreRequestRow = ReflectionScoreRequestClaim &
  Pick<ReflectionScoreRequestUpdate, "spendMicros" | "tokens" | "report">;
