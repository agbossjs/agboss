import { describe, expectTypeOf, it } from "vitest";
import {
  ChannelOutcome,
  type AwaitReplyOutcome,
  type ChannelHandler,
  type ChannelPollAsk,
} from "../../src/index.js";
import type { ChannelOptions } from "../../src/components/decorators.js";
import { PauseResolution } from "../../src/infrastructure/pause-record.js";
import type { Milliseconds } from "../../src/units/index.js";

/**
 * #1492: a channel polls with `pollInterval` and `poll(ask)`; `send` and `poll` return the same `ChannelOutcome`, whose
 * `awaitReply` takes a `nextPollIn` beside `externalRef`; the ask a poll gets and the setting names are pinned.
 */

describe("#1492: the options and the ask of a poll", () => {
  it("pollInterval and maxPollInterval are optional durations on the channel's options", () => {
    expectTypeOf<ChannelOptions["pollInterval"]>().toEqualTypeOf<Milliseconds | undefined>();
    expectTypeOf<ChannelOptions["maxPollInterval"]>().toEqualTypeOf<Milliseconds | undefined>();
  });

  it("a poll's ask carries the pause, its reference, its times, its attempt and a signal", () => {
    expectTypeOf<keyof ChannelPollAsk<unknown>>().toEqualTypeOf<
      | "pauseId"
      | "externalRef"
      | "input"
      | "toolCall"
      | "askedAt"
      | "expiresAt"
      | "attempt"
      | "lastPolledAt"
      | "signal"
    >();
    expectTypeOf<ChannelPollAsk<unknown>["attempt"]>().toEqualTypeOf<number>();
    expectTypeOf<ChannelPollAsk<unknown>["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<ChannelPollAsk<unknown>["lastPolledAt"]>().toEqualTypeOf<Date | undefined>();
  });

  it("poll is an optional method of a channel, returning the outcome send returns", () => {
    expectTypeOf<ChannelHandler<unknown>["poll"]>().toEqualTypeOf<
      ((ask: ChannelPollAsk<unknown>) => ReturnType<ChannelHandler<unknown>["send"]>) | undefined
    >();
  });
});

describe("#1492: awaitReply names when the next poll is due", () => {
  it("takes a nextPollIn duration beside externalRef; a plain number or text is not a duration", () => {
    expectTypeOf<Parameters<typeof ChannelOutcome.awaitReply>[0]>().toEqualTypeOf<
      { readonly externalRef?: string; readonly nextPollIn?: Milliseconds } | undefined
    >();
    expectTypeOf(
      ChannelOutcome.awaitReply({ nextPollIn: 1 as Milliseconds }),
    ).toEqualTypeOf<AwaitReplyOutcome>();
    // @ts-expect-error — a number is not a Milliseconds: minutes(2)
    ChannelOutcome.awaitReply({ nextPollIn: 120_000 });
    // @ts-expect-error — a text is not a duration
    ChannelOutcome.awaitReply({ nextPollIn: "2m" });
    expectTypeOf<AwaitReplyOutcome["nextPollIn"]>().toEqualTypeOf<Milliseconds | undefined>();
  });

  it("a poll's answer has its own resolution", () => {
    expectTypeOf<`${PauseResolution.DecidedOnPoll}`>().toEqualTypeOf<"decided-on-poll">();
  });
});
