import { expect } from "vitest";
import { PauseResolution, PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import { CHANNEL_KEY, DECIDED_ANSWER, RECIPIENTS, seenNow } from "./paused-execution-data.js";
import { kindsOf, peeker } from "./paused-execution-mailboxes.js";
import { claim, DEFAULT, minute, polled, read, type Store } from "./paused-execution-poll-data.js";

/**
 * #1520: the answer a poll found, with the person its channel's system verified — kept as given (never the answer's own
 * actor), never on a pause the claim no longer holds, and one actor with its own answer when two instances race.
 */
type Instances = ContractInstances<Store>;

export const POLL_ACTOR_CASES: readonly ContractCase<Store>[] = [
  {
    name: "resolveOnPoll with an actor (#1520) keeps exactly that actor as the answer's — never the answer's own — read back by every instance",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await polled(first, "p2", 5);
      await claim(first, "p1", 6, 9, "mine");
      await claim(first, "p2", 6, 9, "mine");
      const verified = { id: "github:octocat", orgId: "github-org:agbossjs" };

      const resolved = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        { decision: { approved: true }, actor: { id: "forged" }, byDelegate: true },
        minute(7),
        RECIPIENTS,
        "mine",
        verified,
        await seenNow(second, "p1"),
      );
      const withoutOrg = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p2",
        { decision: { approved: false }, actor: undefined },
        minute(7),
        RECIPIENTS,
        "mine",
        { id: "github:hubot" },
        await seenNow(second, "p2"),
      );

      expect(resolved).toMatchObject({
        status: PauseStatus.Resolved,
        resolution: PauseResolution.DecidedOnPoll,
        answer: { decision: { approved: true }, actor: verified },
      });
      expect(resolved?.answer?.byDelegate).toBeUndefined();
      expect((await read(first, "p1")).answer?.actor).toStrictEqual(verified);
      expect((await read(first, "p2")).answer?.actor).toStrictEqual({ id: "github:hubot" });
      expect(withoutOrg?.answer?.actor).toStrictEqual({ id: "github:hubot" });
    },
  },
  {
    name: "resolveOnPoll with an actor under a claim no longer held writes nothing: the actor is never kept on a pause it did not answer",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "mine");

      const stale = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        DECIDED_ANSWER,
        minute(7),
        RECIPIENTS,
        "theirs",
        { id: "github:octocat" },
        await seenNow(second, "p1"),
      );

      expect(stale).toBeUndefined();
      const stored = await read(first, "p1");
      expect(stored.status).toBe(PauseStatus.Pending);
      expect(stored.answer).toBeUndefined();
    },
  },
  {
    name: "two instances answering one claimed poll with different actors record exactly one answer and its own actor",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "mine");
      const seen = await seenNow(first, "p1");

      const outcomes = await Promise.all(
        [first, second].map((store, at) =>
          store.resolveOnPollByTenantIdAndPauseId(
            DEFAULT,
            "p1",
            { decision: { approved: true, note: `actor-${String(at)}` }, actor: undefined },
            minute(7),
            RECIPIENTS,
            "mine",
            { id: `github:actor-${String(at)}` },
            seen,
          ),
        ),
      );

      const won = outcomes.filter((one) => one !== undefined);
      expect(won).toHaveLength(1);
      const stored = await read(first, "p1");
      expect(stored.answer).toStrictEqual(won[0]?.answer);
      // the actor is the one its own write gave: never one write's decision with another's actor
      const { note } = stored.answer?.decision as { readonly note: string };
      expect(stored.answer?.actor).toStrictEqual({ id: `github:${note}` });
      expect(kindsOf(await peeker(second)(), "p1", CHANNEL_KEY)).toEqual(["closed"]);
    },
  },
];
