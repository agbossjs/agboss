import { expect } from "vitest";
import {
  PauseResolution,
  PauseStatus,
  type PauseRecord,
} from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  APPROVED_BY_MANAGER,
  DECIDED_ANSWER,
  expiringPauseOf,
  RECIPIENTS,
} from "./paused-execution-data.js";
import {
  DEFAULT,
  ids,
  keyOf,
  minute,
  polled,
  read,
  type Store,
} from "./paused-execution-poll-data.js";

/** #1492: the poll state every close clears, and a reassignment's replacement starting afresh. */
type Instances = ContractInstances<Store>;

const NO_POLL = [
  "nextPollAt",
  "pollClaimedUntil",
  "pollClaimToken",
  "pollAttempts",
  "pollConsecutiveFailures",
  "lastPolledAt",
  "refusedCandidateIds",
];

/** What a reassignment must have seen of a pause: its trail, whether it was sent and its deadline. */
const seenOfPause = (pause: PauseRecord) => ({
  trailLength: pause.trail.length,
  isSent: pause.isSent,
  ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt }),
});

export const POLL_CLOSE_CASES: readonly ContractCase<Store>[] = [
  {
    name: "every close clears the poll: resolve, decide at once, cancel, expire; a closed pause is never due",
    run: async ({ first, second }: Instances): Promise<void> => {
      for (const id of ["r", "d", "c", "e"]) {
        await first.findOrCreateByStepKey({
          ...expiringPauseOf(id, keyOf(id)),
          expiresAt: minute(30),
        });
        await first.markSentByTenantIdAndPauseId(DEFAULT, id, RECIPIENTS, undefined, minute(5));
      }
      await first.claimPoll(DEFAULT, "r", minute(6), minute(9), "t");
      await first.reschedulePoll(DEFAULT, "r", "t", {
        at: minute(6),
        nextPollAt: minute(6),
        failures: 0,
        refusedCandidateId: "c-1",
      });
      await first.claimPoll(DEFAULT, "r", minute(6), minute(9), "t3");
      await first.resolveByTenantIdAndPauseId(
        DEFAULT,
        "r",
        APPROVED_BY_MANAGER,
        minute(7),
        RECIPIENTS,
      );
      const seen = await read(first, "d");
      await first.decideByTenantIdAndPauseId(DEFAULT, "d", DECIDED_ANSWER, minute(7), {
        trailLength: seen.trail.length,
        isSent: seen.isSent,
        ...(seen.expiresAt === undefined ? {} : { expiresAt: seen.expiresAt }),
      });
      await first.cancelByTenantIdAndPauseId(
        DEFAULT,
        "c",
        PauseResolution.Cancelled,
        minute(7),
        RECIPIENTS,
      );
      await first.expireByTenantIdAndPauseId(DEFAULT, "e", {}, minute(30), RECIPIENTS);

      for (const id of ["r", "d", "c", "e"]) {
        const stored = await read(second, id);
        expect([id, stored.status]).not.toEqual([id, PauseStatus.Pending]);
        expect({
          id,
          next: stored.nextPollAt,
          until: stored.pollClaimedUntil,
          token: stored.pollClaimToken,
          refused: stored.refusedCandidateIds,
        }).toEqual({ id, next: undefined, until: undefined, token: undefined, refused: undefined });
      }
      expect(await second.findDuePolls(minute(59), 10)).toEqual([]);
    },
  },
  {
    name: "a reassignment's replacement starts with no poll (it is polled once its own send returned); an in-place reassignment keeps the schedule",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "inplace", 5, DEFAULT, "ref-1");
      await polled(first, "moved", 5, DEFAULT, "ref-2");
      // a poll that failed once and is claimed again: every one of the six fields is set when it is moved
      await first.claimPoll(DEFAULT, "moved", minute(6), minute(9), "t");
      await first.reschedulePoll(DEFAULT, "moved", "t", {
        at: minute(6),
        nextPollAt: minute(6),
        failures: 2,
        refusedCandidateId: "c-1",
      });
      await first.claimPoll(DEFAULT, "moved", minute(6), minute(9), "t2");
      const moved = await read(first, "moved");
      expect(moved).toMatchObject({
        pollAttempts: 2,
        pollConsecutiveFailures: 2,
        lastPolledAt: minute(6),
        refusedCandidateIds: ["c-1"],
      });
      const seen = seenOfPause(moved);

      const replacement = await second.reassignByTenantIdAndPauseId(
        DEFAULT,
        "moved",
        { seen, pauseId: "moved-2", assignees: ["someone"] },
        minute(7),
        RECIPIENTS,
      );
      const inPlace = await read(first, "inplace");
      const kept = await second.reassignByTenantIdAndPauseId(
        DEFAULT,
        "inplace",
        {
          assignees: ["someone"],
          seen: seenOfPause(inPlace),
        },
        minute(7),
        RECIPIENTS,
      );

      expect(replacement).toMatchObject({ pauseId: "moved-2", isSent: false });
      // neither the replacement nor the pause it replaced keeps any of the six
      for (const key of NO_POLL) {
        expect(replacement, key).not.toHaveProperty(key);
        expect(await read(first, "moved"), key).not.toHaveProperty(key);
      }
      expect(kept).toMatchObject({
        pauseId: "inplace",
        nextPollAt: minute(5),
        externalRef: "ref-1",
      });
      expect(ids(await second.findDuePolls(minute(10), 10))).toEqual(["default/inplace"]);
    },
  },
];
