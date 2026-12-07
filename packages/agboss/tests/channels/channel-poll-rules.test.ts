/**
 * #1492 AC3: the three assembly diagnostics of a channel's polling — `[channel.poll-interval-required]` (a `poll` method
 * with no `pollInterval`), `[channel.poll-handler-missing]` (`pollInterval` or `maxPollInterval` with no `poll`) and
 * `[channel.poll-interval-too-short]` (under `seconds(5)`, not finite, or a ceiling under the interval) — each with its exact
 * message and node, and the pacing numbers every poll site reads.
 */
import { describe, expect, it } from "vitest";
import { channelRuleViolations } from "../../src/channels/channel-rules.js";
import { pollViolationsOf } from "../../src/channels/channel-poll-rules.js";
import type { PauseChannel } from "../../src/flow/runtime/pause-channel.js";
import {
  backoffOf,
  defaultMaxPollInterval,
  firstPollAt,
  isPollDelay,
  MIN_POLL_INTERVAL,
  pollDelayOf,
  pollingOf,
} from "../../src/channels/channel-polling.js";
import type { ChannelUse } from "../../src/channels/discovery.js";
import { ExternalTask } from "../../src/channels/pause-targets.js";
import { Channel } from "../../src/components/decorators.js";
import { ComponentOptions } from "../../src/components/component-options.js";
import type { ProviderModule } from "../../src/components/container/registrations.js";
import { asFixture } from "../helpers/as-fixture.js";
import type { Class } from "../../src/components/injection.js";
import { PauseRespondent } from "../../src/pause/respondent.js";
import { days, minutes, seconds, type Milliseconds } from "../../src/units/index.js";
import { PurchaseQuestionDto, SpendingLimitAnswerDto } from "../flow/fixtures/questions.fixture.js";

const untypedTask = ExternalTask as (options: object) => (cls: Class) => Class;
const untypedChannel = Channel as (options: object) => (cls: Class) => Class;

class SomeExternalTask {
  readonly mark = "task";
}
const target = untypedTask({
  name: "poll-rules-external-task",
  description: "d",
  input: PurchaseQuestionDto,
  output: SpendingLimitAnswerDto,
  respondent: PauseRespondent.Owner,
  timeout: days(1),
})(SomeExternalTask);

const use: ChannelUse = {
  tool: "ask-tool",
  toolInput: PurchaseQuestionDto,
  target,
  workflow: "w-workflow",
  isQuestion: true,
};

/** A channel of the task with `options` over a valid base; `withPoll` gives it the method. */
function channelOf(options: Record<string, unknown>, withPoll: boolean): Class {
  class Served {
    send(): void {
      return undefined;
    }
  }
  if (withPoll) Object.defineProperty(Served.prototype, "poll", { value: () => undefined });
  return untypedChannel({ name: "poll-rules-channel", target, ttl: days(1), ...options })(Served);
}

const found = (channel: Class) =>
  channelRuleViolations(
    [use],
    asFixture<readonly ProviderModule[]>([{ providers: [channel] }]),
    ComponentOptions.none,
  )
    .filter(({ code }) => code.startsWith("channel.poll"))
    .map(({ code, message, nodes }) => ({ code, message, nodes }));

describe("#1492 AC3: the diagnostics of a channel's polling", () => {
  it("[channel.poll-interval-required]: a poll method with no pollInterval — also with a maxPollInterval alone", () => {
    expect(found(channelOf({}, true))).toEqual([
      {
        code: "channel.poll-interval-required",
        message:
          "channel poll-rules-channel has a poll method but no pollInterval — declare how often it is asked, like pollInterval: minutes(2)",
        nodes: ["poll-rules-channel"],
      },
    ]);
    expect(
      found(channelOf({ maxPollInterval: minutes(30) }, true)).map(({ code }) => code),
    ).toEqual(["channel.poll-interval-required"]);
  });

  it("[channel.poll-handler-missing]: pollInterval or maxPollInterval with no poll method", () => {
    const message =
      "channel poll-rules-channel declares pollInterval or maxPollInterval but has no poll method — add poll(ask), or take the setting out";

    expect(found(channelOf({ pollInterval: minutes(2) }, false))).toEqual([
      { code: "channel.poll-handler-missing", message, nodes: ["poll-rules-channel"] },
    ]);
    expect(found(channelOf({ maxPollInterval: minutes(2) }, false))).toEqual([
      { code: "channel.poll-handler-missing", message, nodes: ["poll-rules-channel"] },
    ]);
  });

  it("[channel.poll-interval-too-short]: under seconds(5), not a finite number, or a ceiling under the interval", () => {
    const tooShort = (options: Record<string, unknown>) =>
      found(channelOf(options, true)).map(({ code, message }) => `${code} ${message}`);

    expect(tooShort({ pollInterval: seconds(4) })).toEqual([
      "channel.poll-interval-too-short channel poll-rules-channel: pollInterval is not a duration of at least seconds(5) — a poll asks an external system, keep it to a pace it can bear",
    ]);
    expect(found(channelOf({ pollInterval: seconds(4) }, true)).map(({ nodes }) => nodes)).toEqual([
      ["poll-rules-channel"],
    ]);
    expect(
      found(channelOf({ pollInterval: minutes(2), maxPollInterval: minutes(1) }, true)).map(
        ({ nodes }) => nodes,
      ),
    ).toEqual([["poll-rules-channel"]]);
    expect(tooShort({ pollInterval: Number.NaN })).toHaveLength(1);
    expect(tooShort({ pollInterval: Number.POSITIVE_INFINITY })).toHaveLength(1);
    expect(tooShort({ pollInterval: "2m" })).toHaveLength(1);
    expect(tooShort({ pollInterval: minutes(2), maxPollInterval: minutes(1) })).toEqual([
      "channel.poll-interval-too-short channel poll-rules-channel: maxPollInterval is shorter than pollInterval — the ceiling of the failure backoff cannot be below the interval",
    ]);
    expect(tooShort({ pollInterval: minutes(2), maxPollInterval: Number.NaN })).toHaveLength(1);
  });

  it("a class that is no @Channel has no polling to check", () => {
    class Plain {
      poll(): void {
        return undefined;
      }
    }

    expect(pollViolationsOf([Plain])).toEqual([]);
  });

  it("a channel that polls on a pace and a channel that never polls pass; the minimum itself passes", () => {
    expect(
      found(channelOf({ pollInterval: minutes(2), maxPollInterval: minutes(2) }, true)),
    ).toEqual([]);
    expect(found(channelOf({ pollInterval: MIN_POLL_INTERVAL }, true))).toEqual([]);
    expect(found(channelOf({}, false))).toEqual([]);
  });
});

describe("#1492 the pace of a poll", () => {
  const channel = (
    poll: boolean,
    pollInterval?: Milliseconds,
    maxPollInterval?: Milliseconds,
  ): PauseChannel =>
    asFixture<PauseChannel>({
      name: "ci-channel",
      sender: poll
        ? { send: () => Promise.resolve(), poll: () => Promise.resolve("polled") }
        : { send: () => Promise.resolve() },
      pollInterval,
      maxPollInterval,
    });

  it("a channel is polled when it has the method and the interval; its ceiling defaults to four intervals or ten minutes", () => {
    expect(pollingOf(channel(false, minutes(2)))).toBeUndefined();
    expect(pollingOf(channel(true))).toBeUndefined();
    expect(pollingOf(undefined)).toBeUndefined();
    expect(pollingOf(channel(true, minutes(2)))).toMatchObject({
      interval: minutes(2),
      max: minutes(10),
    });
    expect(pollingOf(channel(true, minutes(5)))).toMatchObject({
      interval: minutes(5),
      max: minutes(20),
    });
    expect(pollingOf(channel(true, minutes(2), minutes(3)))).toMatchObject({
      interval: minutes(2),
      max: minutes(3),
    });
    expect(defaultMaxPollInterval(seconds(5))).toBe(minutes(10));
  });

  it("a polled channel carries itself and its poll bound to its sender", async () => {
    class Sender {
      readonly mark = "the sender";
      send = (): Promise<void> => Promise.resolve();
      poll(): Promise<unknown> {
        return Promise.resolve(this.mark);
      }
    }
    const asked = asFixture<PauseChannel>({
      name: "ci-channel",
      sender: new Sender(),
      pollInterval: minutes(2),
    });

    const polling = pollingOf(asked);

    expect(polling?.channel).toBe(asked);
    expect(
      await polling?.poll(asFixture<Parameters<NonNullable<typeof polling>["poll"]>[0]>({})),
    ).toBe("the sender");
  });

  it("a delay a channel names is held to [5 s, maxPollInterval]; only a finite positive number is a delay", () => {
    const polling = { interval: minutes(2), max: minutes(10) };

    expect(pollDelayOf(polling, undefined)).toBe(minutes(2));
    expect(pollDelayOf(polling, seconds(1))).toBe(MIN_POLL_INTERVAL);
    expect(pollDelayOf(polling, minutes(3))).toBe(minutes(3));
    expect(pollDelayOf(polling, minutes(60))).toBe(minutes(10));
    for (const bad of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, "5", undefined, null])
      expect(isPollDelay(bad)).toBe(false);
    expect(isPollDelay(1)).toBe(true);
  });

  it("the backoff doubles the interval per failure up to the ceiling, never past it, however long the run", () => {
    const polling = { interval: minutes(2), max: minutes(10) };

    expect([0, 1, 2, 3, 4, 5, 6].map((failures) => backoffOf(polling, failures))).toEqual([
      minutes(2),
      minutes(2),
      minutes(4),
      minutes(8),
      minutes(10),
      minutes(10),
      minutes(10),
    ]);
    expect(backoffOf(polling, 5000)).toBe(minutes(10));
  });

  it("the first poll of a pause sent now: the interval, or the channel's own hint held to the limits; none for a channel never polled", () => {
    const now = new Date("2026-01-05T09:00:00.000Z");
    const polling = channel(true, minutes(2));

    expect(firstPollAt(polling, now)).toEqual(new Date(now.getTime() + minutes(2)));
    expect(firstPollAt(polling, now, minutes(1))).toEqual(new Date(now.getTime() + minutes(1)));
    expect(firstPollAt(polling, now, seconds(1))).toEqual(new Date(now.getTime() + seconds(5)));
    expect(firstPollAt(polling, now, Number.NaN as Milliseconds)).toEqual(
      new Date(now.getTime() + minutes(2)),
    );
    expect(firstPollAt(channel(false, minutes(2)), now)).toBeUndefined();
    expect(firstPollAt(undefined, now)).toBeUndefined();
  });
});
