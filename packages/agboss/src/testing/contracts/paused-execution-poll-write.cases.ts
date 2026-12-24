import { expect } from "vitest";
import { PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { DECIDED_ANSWER, RECIPIENTS, seenNow } from "./paused-execution-data.js";
import {
  claim,
  DEFAULT,
  ids,
  minute,
  polled,
  read,
  type Store,
} from "./paused-execution-poll-data.js";

/** #1492: what only the claim's holder writes — the next schedule, the claim given back — and that a stalled holder's late write changes nothing. */
type Instances = ContractInstances<Store>;

export const POLL_WRITE_CASES: readonly ContractCase<Store>[] = [
  {
    name: "reschedulePoll: only the claim's holder schedules the next poll, clears the claim, keeps the reference unless one is given and counts the failures",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5, DEFAULT, "ci-1");
      await claim(first, "p1", 6, 9, "mine");

      const stale = await second.reschedulePoll(DEFAULT, "p1", "other", {
        at: minute(7),
        nextPollAt: minute(39),
        failures: 0,
      });
      const kept = await second.reschedulePoll(DEFAULT, "p1", "mine", {
        at: minute(7),
        nextPollAt: minute(17),
        failures: 2,
      });

      expect(stale).toBe(false);
      expect(kept).toBe(true);
      const after = await read(first, "p1");
      expect(after).toMatchObject({
        nextPollAt: minute(17),
        lastPolledAt: minute(7),
        pollConsecutiveFailures: 2,
        externalRef: "ci-1",
      });
      expect(after.pollClaimToken).toBeUndefined();
      expect(after.pollClaimedUntil).toBeUndefined();
      // the claim is gone: a second write under the same token changes nothing
      expect(
        await first.reschedulePoll(DEFAULT, "p1", "mine", {
          at: minute(8),
          nextPollAt: minute(59),
          failures: 0,
        }),
      ).toBe(false);
      expect((await read(first, "p1")).nextPollAt).toEqual(minute(17));
    },
  },
  {
    name: "reschedulePoll with a reference replaces it on the pause and on the newest entry of its chain of custody",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5, DEFAULT, "ci-1");
      await claim(first, "p1", 6, 9, "mine");

      await second.reschedulePoll(DEFAULT, "p1", "mine", {
        at: minute(7),
        nextPollAt: minute(17),
        failures: 0,
        externalRef: "ci-2",
      });

      const after = await read(first, "p1");
      expect(after.externalRef).toBe("ci-2");
      expect(after.trail.at(-1)).toMatchObject({ externalRef: "ci-2" });
      expect(after.pollConsecutiveFailures).toBe(0);
    },
  },
  {
    name: "reschedulePoll with a refused candidate appends it deduplicated, newest last and at most 64; none given keeps them; a stale token writes none (#1569)",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      const refuse = async (at: number, token: string, id?: string): Promise<boolean> => {
        await claim(first, "p1", at, at + 3, token);
        return second.reschedulePoll(DEFAULT, "p1", token, {
          at: minute(at),
          nextPollAt: minute(at),
          failures: 0,
          refusedCandidateId: id,
        });
      };

      expect(await refuse(6, "t1", "c-1")).toBe(true);
      expect(await refuse(7, "t2", "c-2")).toBe(true);
      expect((await read(first, "p1")).refusedCandidateIds).toEqual(["c-1", "c-2"]);
      // a repeat moves to the newest place and the list does not grow
      expect(await refuse(8, "t3", "c-1")).toBe(true);
      expect((await read(first, "p1")).refusedCandidateIds).toEqual(["c-2", "c-1"]);
      // none given: they stay
      expect(await refuse(9, "t4")).toBe(true);
      expect((await read(first, "p1")).refusedCandidateIds).toEqual(["c-2", "c-1"]);
      // a stale token writes none
      await claim(first, "p1", 10, 13, "t5");
      expect(
        await second.reschedulePoll(DEFAULT, "p1", "stale", {
          at: minute(10),
          nextPollAt: minute(10),
          failures: 0,
          refusedCandidateId: "c-9",
        }),
      ).toBe(false);
      expect((await read(first, "p1")).refusedCandidateIds).toEqual(["c-2", "c-1"]);
      // the 65th evicts the oldest
      await second.reschedulePoll(DEFAULT, "p1", "t5", {
        at: minute(10),
        nextPollAt: minute(10),
        failures: 0,
      });
      for (let n = 0; n < 63; n += 1) {
        await claim(first, "p1", 10, 13, `x-${String(n)}`);
        await second.reschedulePoll(DEFAULT, "p1", `x-${String(n)}`, {
          at: minute(10),
          nextPollAt: minute(10),
          failures: 0,
          refusedCandidateId: `x-${String(n)}`,
        });
      }
      const full = (await read(first, "p1")).refusedCandidateIds ?? [];
      expect(full).toHaveLength(64);
      expect(full.at(0)).toBe("c-1");
      expect(full.at(-1)).toBe("x-62");
    },
  },
  {
    name: "a stalled holder's late write changes nothing once a peer claimed after the claim lapsed",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "stalled");
      await claim(second, "p1", 9, 12, "peer");

      const lateReschedule = await first.reschedulePoll(DEFAULT, "p1", "stalled", {
        at: minute(10),
        nextPollAt: minute(58),
        failures: 0,
      });
      const lateRelease = await first.releasePoll(DEFAULT, "p1", "stalled");
      const lateAnswer = await first.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        DECIDED_ANSWER,
        minute(10),
        RECIPIENTS,
        "stalled",
        undefined,
        await seenNow(first, "p1"),
      );

      expect([lateReschedule, lateRelease, lateAnswer]).toEqual([false, false, undefined]);
      expect(await read(second, "p1")).toMatchObject({
        status: PauseStatus.Pending,
        pollClaimToken: "peer",
        nextPollAt: minute(5),
      });
    },
  },
  {
    name: "releasePoll gives the claim back and nothing else: the pause stays due and is claimed at once",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "mine");

      expect(await second.releasePoll(DEFAULT, "p1", "other")).toBe(false);
      expect(await second.releasePoll(DEFAULT, "p1", "mine")).toBe(true);

      expect(await read(first, "p1")).toMatchObject({ nextPollAt: minute(5), pollAttempts: 1 });
      expect(ids(await second.findDuePolls(minute(6), 10))).toEqual(["default/p1"]);
      expect(await claim(second, "p1", 6, 9, "next")).toMatchObject({ pollAttempts: 2 });
    },
  },
];
