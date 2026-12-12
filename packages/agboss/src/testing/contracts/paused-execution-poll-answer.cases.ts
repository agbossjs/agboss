import { expect } from "vitest";
import { PauseClosedReason } from "../../infrastructure/pause-record.js";
import { PauseResolution, PauseStatus } from "../../infrastructure/paused-execution.repository.js";
import type { ContractCase } from "./define.js";
import type { ContractInstances } from "./instance-context.js";
import {
  APPROVED_BY_MANAGER,
  CHANNEL_KEY,
  DECIDED_ANSWER,
  expiringPauseOf,
  RECIPIENTS,
} from "./paused-execution-data.js";
import { kindsOf, noticesOf, peeker } from "./paused-execution-mailboxes.js";
import {
  claim,
  DEFAULT,
  keyOf,
  minute,
  polled,
  read,
  type Store,
} from "./paused-execution-poll-data.js";

/** #1492: the answer a poll finds — recorded once beside a webhook's, refused past a deadline. */
type Instances = ContractInstances<Store>;

export const POLL_ANSWER_CASES: readonly ContractCase<Store>[] = [
  {
    name: "resolveOnPoll: the claim's holder answers once — Resolved, DecidedOnPoll, no actor — writing closed to the channel and listeners and clearing the poll",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "mine");

      const wrong = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        APPROVED_BY_MANAGER,
        minute(7),
        RECIPIENTS,
        "other",
      );
      const resolved = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        { decision: { approved: true }, actor: { id: "someone" }, byDelegate: true },
        minute(7),
        RECIPIENTS,
        "mine",
      );

      expect(wrong).toBeUndefined();
      expect(resolved).toMatchObject({
        status: PauseStatus.Resolved,
        resolution: PauseResolution.DecidedOnPoll,
        resolvedAt: minute(7),
        answer: { decision: { approved: true }, actor: undefined },
      });
      expect(resolved?.answer?.byDelegate).toBeUndefined();
      expect(resolved?.nextPollAt).toBeUndefined();
      expect(resolved?.pollClaimToken).toBeUndefined();
      const stored = await read(first, "p1");
      expect(stored.status).toBe(PauseStatus.Resolved);
      expect(stored.pollClaimedUntil).toBeUndefined();
      const claims = await peeker(first)();
      expect(kindsOf(claims, "p1", CHANNEL_KEY)).toEqual(["closed"]);
      expect(noticesOf(claims, "p1", CHANNEL_KEY)[0]).toMatchObject({
        reason: PauseClosedReason.Answered,
        closedAt: minute(7),
      });
    },
  },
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
      );
      const withoutOrg = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p2",
        { decision: { approved: false }, actor: undefined },
        minute(7),
        RECIPIENTS,
        "mine",
        { id: "github:hubot" },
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
  {
    name: "resolveOnPoll is refused at or after the deadline (the expiry's) and on a closed pause",
    run: async ({ first, second }: Instances): Promise<void> => {
      await first.findOrCreateByStepKey({
        ...expiringPauseOf("p1", keyOf("p1")),
        expiresAt: minute(8),
      });
      await first.markSentByTenantIdAndPauseId(DEFAULT, "p1", RECIPIENTS, undefined, minute(5));
      await claim(first, "p1", 6, 9, "mine");

      const atDeadline = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        DECIDED_ANSWER,
        minute(8),
        RECIPIENTS,
        "mine",
      );
      await first.cancelByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        PauseResolution.Cancelled,
        minute(7),
        RECIPIENTS,
      );
      const closed = await second.resolveOnPollByTenantIdAndPauseId(
        DEFAULT,
        "p1",
        DECIDED_ANSWER,
        minute(7),
        RECIPIENTS,
        "mine",
      );

      expect([atDeadline, closed]).toEqual([undefined, undefined]);
      expect((await read(first, "p1")).status).toBe(PauseStatus.Cancelled);
    },
  },
  {
    name: "a webhook's resume and a poll's answer racing for one pause record exactly one answer, from two instances",
    run: async ({ first, second }: Instances): Promise<void> => {
      await polled(first, "p1", 5);
      await claim(first, "p1", 6, 9, "mine");

      const [webhook, poll] = await Promise.all([
        first.resolveByTenantIdAndPauseId(
          DEFAULT,
          "p1",
          APPROVED_BY_MANAGER,
          minute(7),
          RECIPIENTS,
        ),
        second.resolveOnPollByTenantIdAndPauseId(
          DEFAULT,
          "p1",
          DECIDED_ANSWER,
          minute(7),
          RECIPIENTS,
          "mine",
        ),
      ]);

      expect([webhook, poll].filter((one) => one !== undefined)).toHaveLength(1);
      const stored = await read(first, "p1");
      expect(stored.resolution).toBe(
        webhook === undefined ? PauseResolution.DecidedOnPoll : PauseResolution.Replied,
      );
      // one `closed` whichever won
      expect(kindsOf(await peeker(second)(), "p1", CHANNEL_KEY)).toEqual(["closed"]);
    },
  },
];
