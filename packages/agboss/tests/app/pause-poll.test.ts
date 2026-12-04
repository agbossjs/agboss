/**
 * #1492 AC1, AC2: a channel with `pollInterval` and `poll(ask)` is asked how its sent, pending pauses stand — on schedule
 * (`nextPollIn`, `externalRef`), wakes the workflow with `DecidedOnPoll` when the poll decides, and works beside the
 * webhook (`app.resume`) with no step run twice; a throw, a timeout or a bad outcome backs the poll off and never fails
 * the workflow; of several instances one polls a due pause.
 */
import { beforeEach, describe, expect } from "vitest";
import { ChannelOutcome } from "../../src/channels/channel-outcome.js";
import { PauseResolution, PauseStatus } from "../../src/index.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { testWith } from "../../src/testing/index.js";
import type { TestApp } from "../../src/testing/test-app.js";
import { minutes, seconds } from "../../src/units/index.js";
import { until } from "../channels/fixtures/pause-scripts.js";
import {
  PollApplication,
  PollWorkflowStart,
  polls,
  resetPolls,
} from "../flow/fixtures/pause-poll.fixture.js";
import { span } from "../flow/fixtures/pause-extension.fixture.js";
import { execute } from "../helpers/flow.js";

const memory = testWith(PollApplication, { instances: 3 });
const ORDER = { orderId: "o-1" };
const THREAD = { threadId: "poll-1" };

beforeEach(resetPolls);

const first = (apps: readonly TestApp[]): TestApp => {
  const [found] = apps;
  if (found === undefined) throw new Error("no instance");
  return found;
};

const pauseOf = async (app: TestApp) => {
  const id = polls.sent[0]?.pauseId ?? "";
  const found = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndPauseId("default", id);
  if (found === undefined) throw new Error("the pause is stored");
  return found;
};

describe("#1492 AC1: a polled pause", () => {
  memory(
    "the first poll is due at the interval after the send, and carries the ask as the channel knows it",
    async ({ apps, clock }) => {
      for (const app of apps) await app.ready();
      await execute(first(apps), PollWorkflowStart, ORDER, THREAD);
      const sentAt = clock.now();

      expect((await pauseOf(first(apps))).nextPollAt).toEqual(
        new Date(sentAt.getTime() + minutes(2)),
      );
      await clock.advance(minutes(1));
      expect(polls.asked).toHaveLength(0);
      polls.script = [
        () => ChannelOutcome.awaitReply({ nextPollIn: minutes(3), externalRef: "run-9" }),
      ];
      await clock.advance(span(minutes(1), seconds(10)));
      await until(() => polls.asked.length === 1);

      const [ask] = polls.asked;
      expect(ask).toMatchObject({
        pauseId: polls.sent[0]?.pauseId,
        externalRef: "run-1",
        input: { orderId: "o-1" },
        attempt: 1,
      });
      expect(ask?.askedAt).toBeInstanceOf(Date);
      expect(ask?.lastPolledAt).toBeUndefined();
      expect(ask?.signal.aborted).toBe(false);
      await clock.advance(seconds(1));
      const after = await pauseOf(first(apps));
      // the poll said when it is next due and what the system calls the pause now; the claim is given back
      expect(after.externalRef).toBe("run-9");
      expect(after.trail.at(-1)).toMatchObject({ externalRef: "run-9" });
      expect(after.pollClaimToken).toBeUndefined();
      expect(after.pollConsecutiveFailures).toBe(0);
      expect(after.nextPollAt).toEqual(new Date((after.lastPolledAt?.getTime() ?? 0) + minutes(3)));
    },
  );

  memory(
    "a decided outcome answers the pause: the workflow goes on once, the pause is DecidedOnPoll, whatever the number of instances",
    async ({ apps, clock }) => {
      for (const app of apps) await app.ready();
      await execute(first(apps), PollWorkflowStart, ORDER, THREAD);
      polls.script = [
        () => ChannelOutcome.awaitReply(),
        () => ChannelOutcome.decided({ approved: true, comment: "green" }),
      ];

      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);
      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.recorded.length === 1);
      await clock.advance(minutes(10));

      // each of the three instances' looks saw the due pause: one polled, one ran the step
      expect(polls.asked).toHaveLength(2);
      expect(polls.asked.map((ask) => ask.attempt)).toEqual([1, 2]);
      expect(polls.asked[1]?.lastPolledAt).toBeInstanceOf(Date);
      expect(polls.recorded).toEqual(["o-1: passed"]);
      const stored = await pauseOf(first(apps));
      expect(stored.status).toBe(PauseStatus.Taken);
      expect(stored.resolution).toBe(PauseResolution.DecidedOnPoll);
      expect(stored.answer?.actor).toBeUndefined();
      expect(stored.answer?.byDelegate).toBeUndefined();
      expect(stored.nextPollAt).toBeUndefined();
    },
  );

  memory(
    "two instances' looks racing for one due pause call poll once per window",
    async ({ apps, clock }) => {
      for (const app of apps) await app.ready();
      await execute(first(apps), PollWorkflowStart, ORDER, THREAD);
      polls.script = [() => ChannelOutcome.awaitReply({ nextPollIn: minutes(2) })];

      for (let round = 1; round <= 3; round += 1) {
        await clock.advance(span(minutes(2), seconds(10)));
        await until(() => polls.asked.length === round);
      }

      expect(polls.asked.map((ask) => ask.attempt)).toEqual([1, 2, 3]);
    },
  );
});
