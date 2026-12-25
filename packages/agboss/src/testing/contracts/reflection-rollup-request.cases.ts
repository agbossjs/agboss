import { expect } from "vitest";
import type { ReflectionRollupRepository } from "../../infrastructure/reflection-rollup.repository.js";
import type {
  ReflectionScoreRequestClaim,
  ReflectionScoreRequestUpdate,
} from "../../infrastructure/reflection-score-types.js";
import type { ContractCase } from "./define.js";
import { HOUR, LONG_AFTER } from "./reflection-rollup-data.js";

/**
 * The reflection rollup contract's keys (#1664): a `scoreSample` sent again under its key is answered with what the first came to, a
 * dead holder's is taken over with its spend, and only the holder says what became of it.
 */

let keys = 0;

/** A claim of a new `scoreSample` key, for ten minutes from the start of the hour; `over` changes any field. */
export const requestClaimOf = (
  over: Partial<ReflectionScoreRequestClaim> = {},
): ReflectionScoreRequestClaim => {
  keys += 1;
  return {
    tenantId: "acme",
    requestKey: `key-${String(keys)}`,
    requestHash: "request-1",
    claimId: `claim-${String(keys)}`,
    claimedAt: new Date(HOUR),
    claimedUntil: new Date(HOUR + 600_000),
    expiresAt: new Date(Date.UTC(2027, 0, 1)),
    ...over,
  };
};

/** What the holder of `claim` says of it: alive, and what it spent; `over` changes any field. */
export const requestUpdateOf = (
  claim: ReflectionScoreRequestClaim,
  over: Partial<ReflectionScoreRequestUpdate> = {},
): ReflectionScoreRequestUpdate => ({
  tenantId: claim.tenantId,
  requestKey: claim.requestKey,
  claimId: claim.claimId,
  claimedUntil: claim.claimedUntil,
  spendMicros: 40,
  tokens: 12,
  ...over,
});

const at = (minute: number): Date => new Date(HOUR + minute * 60_000);
const REPORT = '{"passed":1}';

/** The same request under the same key again, `minute` minutes into the hour. */
const againAt = (claim: ReflectionScoreRequestClaim, minute: number): ReflectionScoreRequestClaim =>
  requestClaimOf({
    ...{ tenantId: claim.tenantId, requestKey: claim.requestKey, requestHash: claim.requestHash },
    ...{ claimedAt: at(minute), claimedUntil: at(minute + 10) },
  });

const FREE = { isClaimed: true, spendMicros: 0, tokens: 0 };

const REQUEST_CASES: readonly ContractCase<ReflectionRollupRepository>[] = [
  {
    name: "of the same request sent many times at once, one gets the key; the others are told it runs",
    run: async ({ first, second }) => {
      const claim = requestClaimOf();
      const made = await Promise.all(
        Array.from({ length: 10 }, (_, index) =>
          (index % 2 === 0 ? first : second).claimScoreRequest(againAt(claim, 0)),
        ),
      );

      expect(made.filter((one) => one.isClaimed)).toEqual([FREE]);
      const told = made.find((one) => !one.isClaimed);
      expect(told).toMatchObject({ isClaimed: false, requestHash: claim.requestHash });
      expect(told).not.toMatchObject({ report: expect.anything() as unknown });
    },
  },
  {
    name: "another key, and another tenant's same key, are free",
    run: async ({ first, second }) => {
      const claim = requestClaimOf();
      await first.claimScoreRequest(claim);

      expect(await second.claimScoreRequest(requestClaimOf())).toEqual(FREE);
      const { requestKey } = claim;
      const other = requestClaimOf({ requestKey, tenantId: "globex" });
      expect(await second.claimScoreRequest(other)).toEqual(FREE);
    },
  },
  {
    name: "a request that ended is answered with its report, however late, and changes no more",
    run: async ({ first, second }) => {
      const claim = requestClaimOf();
      await first.claimScoreRequest(claim);
      expect(await first.updateScoreRequest(requestUpdateOf(claim, { report: REPORT }))).toBe(true);

      const told = { isClaimed: false, requestHash: claim.requestHash, report: REPORT };
      expect(await second.claimScoreRequest(againAt(claim, 60))).toEqual(told);
      expect(await first.updateScoreRequest(requestUpdateOf(claim, { report: "{}" }))).toBe(false);
      expect(await second.claimScoreRequest(againAt(claim, 60))).toEqual(told);
    },
  },
  {
    name: "a dead holder's key is taken over at its claimedUntil, not before, with what it had spent",
    run: async ({ first, second }) => {
      const claim = requestClaimOf();
      await first.claimScoreRequest(claim);
      const alive = requestUpdateOf(claim, { claimedUntil: at(15) });
      expect(await first.updateScoreRequest(alive)).toBe(true);

      expect(await second.claimScoreRequest(againAt(claim, 14))).toMatchObject({
        isClaimed: false,
      });
      const taken = againAt(claim, 15);
      expect(await second.claimScoreRequest(taken)).toEqual({
        ...{ isClaimed: true, spendMicros: 40, tokens: 12 },
      });
      expect(await first.updateScoreRequest(alive)).toBe(false);
      expect(await second.updateScoreRequest(requestUpdateOf(taken))).toBe(true);
    },
  },
  {
    name: "another request under the key never takes it over: it is told whose the key is",
    run: async ({ first, second }) => {
      const claim = requestClaimOf();
      await first.claimScoreRequest(claim);

      const other = { ...againAt(claim, 60), requestHash: "request-2" };
      expect(await second.claimScoreRequest(other)).toMatchObject({
        ...{ isClaimed: false, requestHash: claim.requestHash },
      });
      expect(await second.claimScoreRequest(againAt(claim, 60))).toMatchObject({ isClaimed: true });
    },
  },
  {
    name: "a key nobody claimed is not updated; the sweep frees one that expired, not one still claimed",
    run: async ({ first, second }) => {
      const claim = requestClaimOf({ expiresAt: at(10) });
      expect(await first.updateScoreRequest(requestUpdateOf(claim))).toBe(false);
      await first.claimScoreRequest(claim);
      await first.updateScoreRequest(requestUpdateOf(claim, { claimedUntil: at(20) }));

      expect(await second.deleteExpiredBefore(at(19), 10)).toBe(0);
      expect(await second.deleteExpiredBefore(LONG_AFTER, 10)).toBe(1);
      expect(await second.claimScoreRequest(againAt(claim, 1))).toEqual(FREE);
    },
  },
  {
    name: "what is no claim and no update is refused, nothing written",
    run: async ({ first, second }) => {
      const invalid = { code: "reflection.invalid-delta" };
      const claim = requestClaimOf();
      const never = new Date(Number.NaN);
      for (const over of [
        ...[{ tenantId: "" }, { requestKey: "" }, { requestHash: "" }, { claimId: "" }],
        ...[{ claimedAt: never }, { claimedUntil: never }, { expiresAt: never }],
        ...[{ claimedUntil: claim.claimedAt }, { expiresAt: claim.claimedAt }],
      ])
        await expect(first.claimScoreRequest({ ...claim, ...over })).rejects.toMatchObject(invalid);
      expect(await second.claimScoreRequest(claim)).toEqual(FREE);
      for (const over of [
        ...[{ tenantId: "" }, { requestKey: "" }, { claimId: "" }, { report: "" }],
        ...[{ claimedUntil: never }, { spendMicros: -1 }, { tokens: 0.5 }],
      ])
        await expect(first.updateScoreRequest(requestUpdateOf(claim, over))).rejects.toMatchObject(
          invalid,
        );
      expect(await second.claimScoreRequest(againAt(claim, 10))).toEqual(FREE);
    },
  },
];

export const reflectionRequestCases = (): readonly ContractCase<ReflectionRollupRepository>[] =>
  REQUEST_CASES;
