/**
 * #1492 AC2, the fault scenarios: a poll that throws, times out or answers with what the framework cannot use backs
 * off and never fails the workflow; a pod that dies mid-poll leaves its claim to lapse and a peer polls again, while the
 * stalled pod's late write changes nothing; a webhook's answer and a poll's answer record exactly once with no step run
 * twice; a cancel, an operator's pause and the framework's hold keep the poll from answering or asking; a clock that
 * runs ahead takes a live claim and the two polls still record one answer.
 */
import { beforeEach, describe, expect } from "vitest";
import { ChannelOutcome, ChannelOutcomeKind } from "../../src/channels/channel-outcome.js";
import { PauseResolution, PauseStatus } from "../../src/index.js";
import { HoldReason } from "../../src/infrastructure/execution-hold.js";
import { ExecutionLeaseRepository } from "../../src/infrastructure/execution-lease.repository.js";
import { PausedExecutionRepository } from "../../src/infrastructure/paused-execution.repository.js";
import { ClockSkew, testWith } from "../../src/testing/index.js";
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
import { logged, RecordingLogger, resetLogged } from "../helpers/log.js";

const memory = testWith(PollApplication, { instances: 2 });
const skewed = testWith(PollApplication, {
  instances: [{}, { clockSkew: ClockSkew.ahead(minutes(5)) }],
});
const ORDER = { orderId: "o-1" };
const THREAD = { threadId: "poll-1" };

beforeEach(resetPolls);

const pauseId = (): string => polls.sent[0]?.pauseId ?? "";
const pauseOf = async (app: TestApp) => {
  const found = await app
    .resolve(PausedExecutionRepository)
    .findByTenantIdAndPauseId("default", pauseId());
  if (found === undefined) throw new Error("the pause is stored");
  return found;
};
const started = async (apps: readonly TestApp[]): Promise<TestApp> => {
  for (const app of apps) await app.ready();
  const [app] = apps;
  if (app === undefined) throw new Error("no instance");
  await execute(app, PollWorkflowStart, ORDER, THREAD);
  return app;
};

/** A poll that stays open until the test lets it go, whatever its signal says. */
function held(): {
  readonly step: () => Promise<unknown>;
  readonly release: (outcome: unknown) => void;
} {
  let release: (outcome: unknown) => void = () => undefined;
  const step = () =>
    new Promise<unknown>((resolve) => {
      release = resolve;
    });
  return {
    step,
    release: (outcome) => {
      release(outcome);
    },
  };
}

describe("#1492 a poll that fails backs off and never fails the workflow", () => {
  memory(
    "a throw: the next poll comes after the interval doubled, up to maxPollInterval, and one that answers resets it",
    async ({ apps, clock }) => {
      const app = await started(apps);
      polls.script = [
        () => {
          throw new Error("the ci is down: secret-token-123");
        },
      ];

      const gaps: number[] = [];
      let polled = 0;
      let wait = span(minutes(2), seconds(10));
      for (const failures of [1, 2, 3, 4, 5]) {
        await clock.advance(wait);
        await until(() => polls.asked.length === polled + 1);
        polled += 1;
        await clock.advance(seconds(1));
        const stored = await pauseOf(app);
        expect(stored.pollConsecutiveFailures).toBe(failures);
        expect(stored.status).toBe(PauseStatus.Pending);
        gaps.push((stored.nextPollAt?.getTime() ?? 0) - (stored.lastPolledAt?.getTime() ?? 0));
        // the next poll is due `gap` after this one ended, which was a second ago
        wait = span((gaps.at(-1) ?? 0) - seconds(1), seconds(5));
      }

      // 2, 4, 8 minutes, then the ceiling: never past maxPollInterval
      expect(gaps).toEqual([minutes(2), minutes(4), minutes(8), minutes(10), minutes(10)]);
      expect(polls.asked.map((ask) => ask.attempt)).toEqual([1, 2, 3, 4, 5]);
      polls.script = [() => ChannelOutcome.awaitReply()];
      await clock.advance(span(minutes(10), seconds(10)));
      await until(() => polls.asked.length === 6);
      await clock.advance(seconds(1));
      expect((await pauseOf(app)).pollConsecutiveFailures).toBe(0);
      expect(polls.recorded).toEqual([]);
    },
  );

  memory(
    "a poll past the channel's timeout is aborted through its signal and counts as a failure",
    async ({ apps, clock }) => {
      const app = await started(apps);
      const never = held();
      polls.script = [never.step];

      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);
      const [ask] = polls.asked;
      expect(ask?.signal.aborted).toBe(false);
      await clock.advance(seconds(20));
      await until(async () => (await pauseOf(app)).pollConsecutiveFailures === 1);

      expect(ask?.signal.aborted).toBe(true);
      expect((await pauseOf(app)).status).toBe(PauseStatus.Pending);
      never.release(ChannelOutcome.decided({ approved: true }));
      await clock.advance(seconds(1));
      // the late answer of the poll that was given up changes nothing
      expect((await pauseOf(app)).status).toBe(PauseStatus.Pending);
      expect(polls.recorded).toEqual([]);
    },
  );

  memory(
    "an outcome the framework cannot use is a failure, not a workflow failure: no outcome, a bad delay, a bad reference, an answer that fits no DTO",
    async ({ apps, clock }) => {
      const app = await started(apps);
      polls.script = [
        () => "done",
        () => ({ kind: ChannelOutcomeKind.AwaitReply, nextPollIn: Number.NaN }),
        () => ({ kind: ChannelOutcomeKind.AwaitReply, nextPollIn: -5 }),
        () => ChannelOutcome.awaitReply({ externalRef: "has\0nul" }),
        () => ChannelOutcome.decided({ approved: "yes" }),
      ];

      for (let failures = 1; failures <= 5; failures += 1) {
        await clock.advance(failures === 1 ? span(minutes(2), seconds(10)) : minutes(10));
        await until(() => polls.asked.length === failures);
        await clock.advance(seconds(1));
        expect((await pauseOf(app)).pollConsecutiveFailures).toBe(failures);
      }

      expect((await pauseOf(app)).status).toBe(PauseStatus.Pending);
      expect(polls.recorded).toEqual([]);
    },
  );

  memory(
    "a poll that calls a port that writes is refused before the port acts (read-only for effects), and is a failure",
    async ({ apps, clock }) => {
      const app = await started(apps);
      polls.pollWrites = true;

      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);
      await clock.advance(seconds(1));

      expect(polls.writes).toBe(0);
      expect((await pauseOf(app)).pollConsecutiveFailures).toBe(1);
    },
  );
});

const manager = { actor: { id: "manager-17" } };
const TREE = (root: string) => ({ tenantId: "default", rootExecutionId: root });

describe("#1492 the poll and the webhook, a cancel, an operator, the framework's hold", () => {
  memory(
    "a webhook's answer given while the poll is in flight wins: the poll's late decision is discarded and the step runs once",
    async ({ apps, clock }) => {
      const app = await started(apps);
      const open = held();
      polls.script = [open.step];
      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);

      await app.resume({ pauseId: pauseId(), decision: { approved: false } }, manager);
      open.release(ChannelOutcome.decided({ approved: true }));
      await clock.advance(minutes(10));

      expect(polls.recorded).toEqual(["o-1: failed"]);
      expect((await pauseOf(app)).resolution).toBe(PauseResolution.Replied);
      expect(polls.asked).toHaveLength(1);
    },
  );

  memory(
    "a poll's decision recorded first wins: the late webhook finds the pause closed, the step ran once with the polled answer",
    async ({ apps, clock }) => {
      const app = await started(apps);
      polls.script = [() => ChannelOutcome.decided({ approved: true })];

      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.recorded.length === 1);
      const late = app.resume({ pauseId: pauseId(), decision: { approved: false } }, manager);

      await expect(late).rejects.toMatchObject({ kind: "closed" });
      expect(polls.recorded).toEqual(["o-1: passed"]);
    },
  );

  memory(
    "a cancel while the poll is in flight: the decision it brings is discarded, no step runs",
    async ({ apps, clock }) => {
      const app = await started(apps);
      const open = held();
      polls.script = [open.step];
      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);

      await app.cancel(THREAD.threadId);
      open.release(ChannelOutcome.decided({ approved: true }));
      await clock.advance(minutes(10));

      expect(polls.recorded).toEqual([]);
      expect((await pauseOf(app)).status).toBe(PauseStatus.Cancelled);
      // a closed pause is polled no more
      expect(polls.asked).toHaveLength(1);
    },
  );

  memory(
    "an operator's pause keeps the poll away; the unpause is polled at the next tick",
    async ({ apps, clock }) => {
      const app = await started(apps);
      polls.script = [() => ChannelOutcome.decided({ approved: true })];
      await app.pause(THREAD.threadId);

      await clock.advance(minutes(10));
      expect(polls.asked).toHaveLength(0);
      await app.unpause(THREAD.threadId);
      await clock.advance(seconds(10));
      await until(() => polls.recorded.length === 1);

      expect(polls.recorded).toEqual(["o-1: passed"]);
    },
  );

  memory(
    "the framework's hold keeps the poll away and keeps its schedule; the lift polls at the next tick",
    async ({ apps, clock }) => {
      const app = await started(apps);
      const root = (await pauseOf(app)).rootExecutionId;
      polls.script = [() => ChannelOutcome.decided({ approved: true })];
      await app
        .resolve(ExecutionLeaseRepository)
        .raiseFrameworkHold(TREE(root), { reason: HoldReason.RequiredInputMissing });

      await clock.advance(minutes(10));
      expect(polls.asked).toHaveLength(0);
      await app.liftHold({ executionId: root });
      await clock.advance(seconds(10));
      await until(() => polls.recorded.length === 1);

      expect(polls.recorded).toEqual(["o-1: passed"]);
    },
  );

  memory(
    "a hold raised while the poll is in flight: its decision is not recorded, the claim is given back, and the lift polls again",
    async ({ apps, clock }) => {
      const app = await started(apps);
      const root = (await pauseOf(app)).rootExecutionId;
      const open = held();
      polls.script = [open.step, () => ChannelOutcome.decided({ approved: true })];
      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);
      await app
        .resolve(ExecutionLeaseRepository)
        .raiseFrameworkHold(TREE(root), { reason: HoldReason.RequiredInputMissing });

      open.release(ChannelOutcome.decided({ approved: false }));
      await until(async () => (await pauseOf(app)).pollClaimToken === undefined);

      expect((await pauseOf(app)).status).toBe(PauseStatus.Pending);
      expect(polls.recorded).toEqual([]);
      await app.liftHold({ executionId: root });
      await clock.advance(seconds(10));
      await until(() => polls.recorded.length === 1);
      expect(polls.recorded).toEqual(["o-1: passed"]);
      expect(polls.asked.map((ask) => ask.attempt)).toEqual([1, 2]);
    },
  );

  memory(
    "a pod that died mid-poll leaves its claim: nobody polls inside it, a peer polls once it lapsed, and the dead pod's late write changes nothing",
    async ({ apps, clock }) => {
      const app = await started(apps);
      const pauses = app.resolve(PausedExecutionRepository);
      const due = (await pauseOf(app)).nextPollAt ?? new Date(0);
      polls.script = [() => ChannelOutcome.awaitReply()];
      // the dead pod claimed the poll the moment it was due, for the channel's timeout and a grace of 10 s
      const claimed = await pauses.claimPoll(
        "default",
        pauseId(),
        due,
        new Date(due.getTime() + seconds(25)),
        "dead-pod-token",
      );
      expect(claimed?.pollAttempts).toBe(1);

      await clock.advance(span(minutes(2), seconds(20)));
      expect(polls.asked).toHaveLength(0);
      await clock.advance(seconds(10));
      await until(() => polls.asked.length === 1);
      await clock.advance(seconds(1));

      expect(polls.asked[0]?.attempt).toBe(2);
      const late = await pauses.reschedulePoll("default", pauseId(), "dead-pod-token", {
        at: clock.now(),
        nextPollAt: new Date(clock.now().getTime() + minutes(50)),
        failures: 0,
      });
      expect(late).toBe(false);
      expect(
        ((await pauseOf(app)).nextPollAt?.getTime() ?? 0) - clock.now().getTime(),
      ).toBeLessThan(minutes(10));
    },
  );
});

describe("#1492 clock skew", () => {
  skewed(
    "an instance whose clock is 5 minutes ahead polls the due pause 5 minutes early — once, and the answer is recorded once",
    async ({ apps, clock }) => {
      await started(apps);
      polls.script = [() => ChannelOutcome.decided({ approved: true })];

      // due at 2 minutes on the slow clock, 5 minutes before on the fast one
      await clock.advance(seconds(10));
      await until(() => polls.recorded.length === 1);
      await clock.advance(minutes(30));

      expect(polls.asked).toHaveLength(1);
      expect(polls.recorded).toEqual(["o-1: passed"]);
    },
  );
});

const logging = testWith(PollApplication, { services: [RecordingLogger] });

describe("#1492 what the log says of a poll that failed", () => {
  beforeEach(resetLogged);

  logging(
    "an answer that fits no DTO is told as an invalid outcome, a throw as a failure — never with the message or the payload",
    async ({ apps, clock }) => {
      await started(apps);
      polls.script = [
        () => ChannelOutcome.decided({ approved: "yes" }),
        () => {
          throw new Error("the ci says: secret-token-123");
        },
      ];

      await clock.advance(span(minutes(2), seconds(10)));
      await until(() => polls.asked.length === 1);
      await clock.advance(span(minutes(4), seconds(10)));
      await until(() => polls.asked.length === 2);
      await clock.advance(seconds(1));

      const told = logged.filter((entry) => entry.code.startsWith("pause.poll-"));
      expect(told.map((entry) => entry.code)).toEqual([
        "pause.poll-invalid-outcome",
        "pause.poll-failed",
      ]);
      expect(told.map((entry) => entry.message).join(" ")).not.toContain("secret-token-123");
      expect(told.map((entry) => entry.message).join(" ")).not.toContain("approved");
    },
  );
});
