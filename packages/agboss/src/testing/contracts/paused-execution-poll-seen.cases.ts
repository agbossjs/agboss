import { expect } from "vitest";
import { PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import type { PauseSeen } from "../../infrastructure/pause-notices.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  CHANNEL_KEY,
  DECIDED_ANSWER,
  RECIPIENTS,
  seenNow,
  withSeen,
} from "./paused-execution-data.js";
import { kindsOf, peeker } from "./paused-execution-mailboxes.js";
import { reassignWith } from "./paused-execution-reassign-data.js";
import { claim, DEFAULT, minute, polled, read, type Store } from "./paused-execution-poll-data.js";

/**
 * #1520: the answer a poll found was checked — who gave it, what it says — over the pause as the poll claimed it. A pause changed
 * in place since (assigned to someone else, another deadline) is another question to another person: its claim still holds, and
 * the answer is refused all the same.
 */
type Instances = ContractInstances<Store>;

const VERIFIED = { id: "github:octocat" };

/** Each in-place change that makes the check stale. */
const CHANGES: Readonly<Record<string, (store: Store) => Promise<unknown>>> = {
  "assigned to someone else": (store) =>
    reassignWith(store, "p1", { assignees: ["manager"] }, minute(7)),
  "given another deadline": async (store) =>
    store.changeTimeoutByTenantIdAndPauseId(
      DEFAULT,
      "p1",
      await withSeen(store, "p1", { expiresAt: minute(50) }),
      minute(7),
      RECIPIENTS,
    ),
};

export const POLL_SEEN_CASES: readonly ContractCase<Store>[] = Object.entries(CHANGES).map(
  ([what, change]) => ({
    name: `resolveOnPoll over a pause ${what} since the claim records nothing, though the claim still holds; over what it is now it does`,
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "mine");
      const checked = await seenNow(first, "p1");
      const answer = (store: Store, seen: PauseSeen) =>
        store.resolveOnPollByTenantIdAndPauseId(
          DEFAULT,
          "p1",
          DECIDED_ANSWER,
          minute(8),
          RECIPIENTS,
          "mine",
          VERIFIED,
          seen,
        );

      await change(second);
      const stale = await answer(first, checked);

      expect(stale).toBeUndefined();
      const waiting = await read(second, "p1");
      expect(waiting).toMatchObject({ status: PauseStatus.Pending, pollClaimToken: "mine" });
      expect(waiting.answer).toBeUndefined();
      expect(kindsOf(await peeker(second)(), "p1", CHANNEL_KEY)).not.toContain("closed");

      expect((await answer(first, await seenNow(second, "p1")))?.answer?.actor).toStrictEqual(
        VERIFIED,
      );
    },
  }),
);
