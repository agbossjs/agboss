import { expect } from "vitest";
import { PauseResolution, PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { expiringPauseOf, pauseOf, RECIPIENTS } from "./paused-execution-data.js";
import {
  claim,
  DEFAULT,
  ids,
  keyOf,
  minute,
  polled,
  read,
  type Store,
} from "./paused-execution-poll-data.js";

/** #1492: the first poll `markSent` schedules, the scan that finds a due poll, the claim that takes it — of two instances racing, exactly one. */
type Instances = ContractInstances<Store>;

export const POLL_SCAN_CASES: readonly ContractCase<Store>[] = [
  {
    name: "markSent with nextPollAt schedules a pending pause's first poll, once; without it, or on a closed pause, nothing is scheduled",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.findOrCreateByStepKey(pauseOf("p1", keyOf("p1")));
      await first.findOrCreateByStepKey(pauseOf("p2", keyOf("p2")));
      await first.findOrCreateByStepKey(pauseOf("p3", keyOf("p3")));
      await first.cancelByTenantIdAndPauseId(DEFAULT, "p3", PauseResolution.Cancelled, minute(0), {
        listeners: [],
      });

      await first.markSentByTenantIdAndPauseId(DEFAULT, "p1", RECIPIENTS, undefined, minute(5));
      await first.markSentByTenantIdAndPauseId(DEFAULT, "p2", RECIPIENTS);
      await first.markSentByTenantIdAndPauseId(DEFAULT, "p3", RECIPIENTS, undefined, minute(5));
      // a second markSent (a re-entry) never moves the schedule
      await second.markSentByTenantIdAndPauseId(DEFAULT, "p1", RECIPIENTS, undefined, minute(50));

      expect((await read(second, "p1")).nextPollAt).toEqual(minute(5));
      expect((await read(second, "p2")).nextPollAt).toBeUndefined();
      expect((await read(second, "p3")).nextPollAt).toBeUndefined();
      expect(ids(await second.findDuePolls(minute(59), 10))).toEqual(["default/p1"]);
    },
  },
  {
    name: "findDuePolls: pending, sent, due, unclaimed and open pauses of every tenant, by time then tenant and id, at most limit, past the keyset",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 3);
      await polled(first, "p1", 3, "acme");
      await polled(first, "p2", 1);
      await polled(first, "p9", 30);
      // never sent: not polled
      await first.findOrCreateByStepKey(pauseOf("unsent", keyOf("unsent")));
      // closed: not polled
      await polled(first, "closed", 1);
      await first.cancelByTenantIdAndPauseId(
        DEFAULT,
        "closed",
        PauseResolution.Cancelled,
        minute(2),
        RECIPIENTS,
      );

      const due = await second.findDuePolls(minute(10), 10);

      expect(ids(due)).toEqual(["default/p2", "acme/p1", "default/p1"]);
      expect(ids(await second.findDuePolls(minute(10), 2))).toEqual(["default/p2", "acme/p1"]);
      const last = due[1];
      if (last?.nextPollAt === undefined) return expect.fail("a due pause has its time");
      const after = { at: last.nextPollAt, tenantId: last.tenantId, pauseId: last.pauseId };
      expect(ids(await second.findDuePolls(minute(10), 10, after))).toEqual(["default/p1"]);
      expect(await second.findDuePolls(minute(0), 10)).toEqual([]);
      for (const limit of [0, 1001, 1.5])
        await expect(second.findDuePolls(minute(10), limit)).rejects.toBeInstanceOf(RangeError);
    },
  },
  {
    name: "findDuePolls leaves a pause whose deadline is at or before the time to the expiry (I1, I2), and one whose claim is live",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.findOrCreateByStepKey({
        ...expiringPauseOf("late", keyOf("late")),
        expiresAt: minute(20),
      });
      await first.markSentByTenantIdAndPauseId(DEFAULT, "late", RECIPIENTS, undefined, minute(5));
      await polled(first, "claimed", 5);
      await claim(first, "claimed", 6, 30, "t-1");

      expect(ids(await second.findDuePolls(minute(19), 10))).toEqual(["default/late"]);
      expect(await second.findDuePolls(minute(20), 10)).toEqual([]);
      expect(ids(await second.findDuePolls(minute(29), 10))).toEqual([]);
      // the claim lapsed: the pause is due again (the deadline pause stays the expiry's)
      expect(ids(await second.findDuePolls(minute(30), 10))).toEqual(["default/claimed"]);
    },
  },
  {
    name: "claimPoll: of two instances racing for one due pause exactly one claims it, the attempt counts from 1",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);

      const results = await Promise.all([
        claim(first, "p1", 6, 9, "token-first"),
        claim(second, "p1", 6, 9, "token-second"),
      ]);

      const winners = results.filter((one) => one !== undefined);
      expect(winners).toHaveLength(1);
      const stored = await read(first, "p1");
      expect(stored).toMatchObject({
        pollAttempts: 1,
        pollClaimedUntil: minute(9),
        status: PauseStatus.Pending,
      });
      expect(stored.pollClaimToken).toBe(winners[0]?.pollClaimToken);
      expect(["token-first", "token-second"]).toContain(stored.pollClaimToken);
    },
  },
  {
    name: "claimPoll applies only while the poll is due, the pause pending and open, the claim over: a lapsed claim is taken again with the next attempt",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await first.findOrCreateByStepKey({
        ...expiringPauseOf("p2", keyOf("p2")),
        expiresAt: minute(8),
      });
      await first.markSentByTenantIdAndPauseId(DEFAULT, "p2", RECIPIENTS, undefined, minute(5));
      await first.findOrCreateByStepKey(pauseOf("unsent", keyOf("unsent")));

      expect(await claim(second, "p1", 4, 9, "early")).toBeUndefined();
      expect(await claim(second, "p2", 8, 12, "late")).toBeUndefined();
      expect(await claim(second, "unsent", 6, 9, "unsent")).toBeUndefined();
      expect(await second.claimPoll(DEFAULT, "nobody", minute(6), minute(9), "x")).toBeUndefined();
      expect(await second.claimPoll("acme", "p1", minute(6), minute(9), "x")).toBeUndefined();
      // a claim that ends no later than it began is no claim
      expect(await claim(second, "p1", 6, 6, "empty")).toBeUndefined();
      expect(await claim(first, "p1", 6, 9, "one")).toMatchObject({ pollAttempts: 1 });
      expect(await claim(second, "p1", 8, 12, "two")).toBeUndefined();
      expect(await claim(second, "p1", 9, 12, "two")).toMatchObject({
        pollAttempts: 2,
        pollClaimToken: "two",
        pollClaimedUntil: minute(12),
      });
    },
  },
];
