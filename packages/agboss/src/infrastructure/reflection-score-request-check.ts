import { ReflectionDeltaInvalidError } from "./reflection-rollup-check.js";
import type {
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestUpdate,
} from "./reflection-score-types.js";

/** What a rollup store refuses of a `scoreSample` under a key before it writes (#1664): the field, never its value. */

const isNamed = (value: unknown): boolean => typeof value === "string" && value !== "";
const isValidDate = (value: unknown): value is Date =>
  value instanceof Date && !Number.isNaN(value.getTime());
const isCount = (value: unknown): boolean => Number.isSafeInteger(value) && Number(value) >= 0;

const refuse = (what: string, field: string | undefined): void => {
  if (field !== undefined)
    throw new ReflectionDeltaInvalidError({ reason: `the request's ${field} ${what}` });
};

/** Refuses what is no claim of a key with `ReflectionDeltaInvalidError`: what a store calls first in `claimScoreRequest`. */
export function assertReflectionScoreRequestClaim(claim: ReflectionScoreRequestClaim): void {
  const names = ["tenantId", "requestKey", "requestHash", "claimId"] as const;
  refuse(
    "is empty",
    names.find((field) => !isNamed(claim[field])),
  );
  const dates = ["claimedAt", "claimedUntil", "expiresAt"] as const;
  refuse(
    "is no valid Date",
    dates.find((field) => !isValidDate(claim[field])),
  );
  if (claim.claimedUntil <= claim.claimedAt) refuse("is not after claimedAt", "claimedUntil");
  if (claim.expiresAt < claim.claimedUntil) refuse("is before claimedUntil", "expiresAt");
}

/** Refuses what is no update of a key with `ReflectionDeltaInvalidError`: what a store calls first in `updateScoreRequest`. */
export function assertReflectionScoreRequestUpdate(update: ReflectionScoreRequestUpdate): void {
  const names = ["tenantId", "requestKey", "claimId"] as const;
  refuse(
    "is empty",
    names.find((field) => !isNamed(update[field])),
  );
  if (update.report !== undefined && !isNamed(update.report)) refuse("is empty", "report");
  if (!isValidDate(update.claimedUntil)) refuse("is no valid Date", "claimedUntil");
  const counts = ["spendMicros", "tokens"] as const;
  refuse(
    "is no whole number from 0",
    counts.find((field) => !isCount(update[field])),
  );
}
