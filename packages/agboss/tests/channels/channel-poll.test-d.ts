import { describe, expectTypeOf, it } from "vitest";
import {
  ChannelOutcome,
  type AwaitReplyOutcome,
  type ChannelHandler,
  type ChannelPollAsk,
  type ChannelPollOutcome,
  type DecidedOutcome,
  type RepliedOutcome,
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
      | "refusedCandidateIds"
      | "lastRefusedCandidateId"
      | "signal"
    >();
    expectTypeOf<ChannelPollAsk<unknown>["attempt"]>().toEqualTypeOf<number>();
    expectTypeOf<ChannelPollAsk<unknown>["signal"]>().toEqualTypeOf<AbortSignal>();
    expectTypeOf<ChannelPollAsk<unknown>["lastPolledAt"]>().toEqualTypeOf<Date | undefined>();
  });

  it("poll is an optional method of a channel, returning an outcome of send or a person's reply (#1520)", () => {
    expectTypeOf<ChannelHandler<unknown>["poll"]>().toEqualTypeOf<
      ((ask: ChannelPollAsk<unknown>) => Promise<ChannelPollOutcome<unknown>>) | undefined
    >();
  });

  it("decided and replied take who answered, a PauseActor, and only from poll is a reply an outcome (#1520)", () => {
    expectTypeOf(
      ChannelOutcome.decided({ approved: true }, { actor: { id: "github:octocat" } }),
    ).toEqualTypeOf<DecidedOutcome<{ approved: boolean }>>();
    expectTypeOf(ChannelOutcome.replied("lgtm")).toEqualTypeOf<RepliedOutcome>();
    expectTypeOf<RepliedOutcome>().not.toExtend<ReturnType<ChannelHandler<unknown>["send"]>>();
    // @ts-expect-error — an actor names who answered by its id
    ChannelOutcome.decided({ approved: true }, { actor: { name: "octocat" } });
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
