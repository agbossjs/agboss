/**
 * #1569 — `ChannelOutcome.decided/replied(…, { candidateId })` from a channel's `poll()`: a candidate the core refuses
 * (`permitAnswer` denies its actor, no interpreter reads its text, its decision fails the answer DTO) is remembered on the
 * pause and handed back on the next polls as `ask.refusedCandidateIds` / `ask.lastRefusedCandidateId`; a malformed id is
 * an invalid outcome; the ids go with the pause's close.
 */
import { afterAll, beforeEach, describe, expect } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { PausedExecutionRepository, PauseResolution, PauseStatus } from "../../src/index.js";
import type { PauseRecord } from "../../src/infrastructure/pause-record.js";
import { callTool, replyWith, testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import type { VirtualClock } from "../../src/testing/clock.js";
import { minutes, seconds } from "../../src/units/index.js";
import { span } from "../flow/fixtures/pause-extension.fixture.js";
import { execute } from "../helpers/flow.js";
import { until } from "../helpers/until.js";
import { sqliteFilePerTest } from "../infrastructure/sqlite/fixtures/sqlite.workflow.js";
import {
  PollActorApplication,
  PolledClerkAgent,
  PolledRefundTool,
  PolledStart,
  resetVendor,
  vendor,
} from "./poll-actor.fixture.js";

sqliteFilePerTest();
process.env.AGBOSS_SQLITE_TEST_ANONYMISATION = "poll-refused-anonymisation-secret-0123456789";
afterAll(() => {
  delete process.env.AGBOSS_SQLITE_TEST_ANONYMISATION;
});
const one = testWith(PollActorApplication, { storage: "listed" });

const OCTOCAT = { id: "github:octocat" };
const MALLORY = { id: "github:mallory" };

beforeEach(resetVendor);

async function refundAsked(
  app: TestApp,
  mockModel: (agent: typeof PolledClerkAgent) => { thenReturn: (...steps: unknown[]) => unknown },
  isAnswered = false,
): Promise<void> {
  const steps = [callTool(PolledRefundTool, { orderId: "A-1" })];
  mockModel(PolledClerkAgent).thenReturn(...steps, ...(isAnswered ? [replyWith("Refunded.")] : []));
  await app.ready();
  await execute(app, PolledStart, { text: "refund A-1" }, { threadId: "refund-1" });
}

const pauseOf = async (app: TestApp): Promise<PauseRecord> => {
  const found = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndPauseId("default", vendor.sent[0]?.pauseId ?? "");
  if (found === undefined) throw new Error("the pause is stored");
  return found;
};

/** Lets poll number `count` run: its interval (the failure backoff of a bad one is longer), the claim and the write. */
async function polled(clock: VirtualClock, count: number): Promise<void> {
  await clock.advance(span(minutes(10), seconds(10)));
  await until(() => vendor.asked.length >= count, "the channel's poll");
  await clock.advance(seconds(1));
}

describe("#1569: the candidates a poll's refusals remember", () => {
  one(
    "two refused candidates are handed back oldest first on the next polls, and the valid one then answers, clearing them",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never, true);
      vendor.script = [
        () => ChannelOutcome.decided({ approved: true }, { actor: MALLORY, candidateId: "101" }),
        () => ChannelOutcome.replied("hmm", { actor: OCTOCAT, candidateId: "102" }),
        () => ChannelOutcome.decided({ approved: true }, { actor: OCTOCAT, candidateId: "103" }),
      ];

      await polled(clock, 1);
      expect((await pauseOf(app)).refusedCandidateIds).toEqual(["101"]);
      await polled(clock, 2);
      expect((await pauseOf(app)).refusedCandidateIds).toEqual(["101", "102"]);
      await polled(clock, 3);
      await until(() => vendor.refunded.length === 1, "the refund");
      await clock.advance(seconds(1));

      expect(vendor.asked.map((ask) => ask.refusedCandidateIds)).toEqual([
        [],
        ["101"],
        ["101", "102"],
      ]);
      expect(vendor.asked.map((ask) => ask.lastRefusedCandidateId)).toEqual([
        undefined,
        "101",
        "102",
      ]);
      const stored = await pauseOf(app);
      expect(stored.resolution).toBe(PauseResolution.DecidedOnPoll);
      expect(stored.refusedCandidateIds).toBeUndefined();
    },
  );

  one(
    "a refused decision of a candidate that fails the answer DTO is remembered; with no candidateId it is an invalid outcome",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [
        () => ChannelOutcome.decided({ approved: "maybe" }, { candidateId: "7" }),
        () => ChannelOutcome.decided({ approved: "maybe" }),
        () => ChannelOutcome.awaitReply(),
      ];

      await polled(clock, 1);
      const named = await pauseOf(app);
      expect(named.refusedCandidateIds).toEqual(["7"]);
      expect(named.pollConsecutiveFailures).toBe(0);
      await polled(clock, 2);
      const unnamed = await pauseOf(app);
      expect(unnamed.refusedCandidateIds).toEqual(["7"]);
      expect(unnamed.pollConsecutiveFailures).toBe(1);
    },
  );

  one(
    "#1520: a decision with a key the answer does not have is one that fails it",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [
        () =>
          ChannelOutcome.decided({ approved: true, reson: "once" } as never, { candidateId: "7" }),
        () => ChannelOutcome.awaitReply(),
      ];

      await polled(clock, 1);

      const named = await pauseOf(app);
      expect(named.refusedCandidateIds).toEqual(["7"]);
      expect(named.status).toBe(PauseStatus.Pending);
      expect(vendor.refunded).toEqual([]);
    },
  );

  one(
    "a malformed candidateId is an invalid outcome: backed off, nothing remembered",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [
        () => ChannelOutcome.decided({ approved: true }, { candidateId: "with space" }),
        () => ChannelOutcome.decided({ approved: true }, { candidateId: "" }),
        () => ChannelOutcome.decided({ approved: true }, { candidateId: "é" }),
        () => ChannelOutcome.decided({ approved: true }, { candidateId: "x".repeat(257) }),
      ];

      for (const count of [1, 2, 3, 4]) {
        await polled(clock, count);
        const stored = await pauseOf(app);
        expect(stored.status).toBe(PauseStatus.Pending);
        expect(stored.refusedCandidateIds).toBeUndefined();
        expect(stored.pollConsecutiveFailures).toBe(count);
      }
      expect(vendor.refunded).toEqual([]);
    },
  );

  one(
    "a channel that names no candidate sees an empty list and no last one",
    async ({ app, clock, mockModel }) => {
      await refundAsked(app, mockModel as never);
      vendor.script = [() => ChannelOutcome.awaitReply()];

      await polled(clock, 1);

      expect(vendor.asked[0]?.refusedCandidateIds).toEqual([]);
      expect(vendor.asked[0]).not.toHaveProperty("lastRefusedCandidateId");
    },
  );
});
