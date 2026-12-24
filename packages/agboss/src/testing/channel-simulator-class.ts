import { ChannelOutcome, type ChannelPollOutcome } from "../channels/channel-outcome.js";
import type { ChannelAsk } from "../channels/channel-handler.js";
import { channelTargetOf } from "../channels/pause-targets.js";
import { Channel } from "../components/decorators.js";
import type { Class } from "../components/injection.js";
import { componentOf } from "../components/metadata.js";
import { nameOf } from "../components/name-of.js";
import { seconds, type Milliseconds } from "../units/index.js";
import { TestFailure } from "./errors.js";
import type { CardBook, NoticeOf } from "./channel-simulator-book.js";

/**
 * The classes the simulator puts in a channel's place (#1622): the `@Channel` options of the real
 * class — or of the class `ChannelSimulator.for` made — without its `deps`, and a handler that tells the
 * test's book what it is sent and told.
 */

/** What `ChannelSimulator.for` may set of the `@Channel` it makes (the rest is the target's). */
export interface ChannelSimulatorForOptions {
  readonly name?: string;
  readonly ttl?: Milliseconds;
  readonly timeout?: Milliseconds;
  readonly pollInterval?: Milliseconds;
}

/** The marker of a class `ChannelSimulator.for` made: the options it was asked for, per target. */
const SIMULATED = Symbol("agboss.simulated-channel");

interface SimulatedMarker {
  readonly target: Class;
  readonly options: ChannelSimulatorForOptions;
}

const markerOf = (cls: unknown): SimulatedMarker | undefined => {
  const found: unknown = typeof cls === "function" ? Reflect.get(cls, SIMULATED) : undefined;
  return found === undefined ? undefined : (found as SimulatedMarker);
};

export const isSimulatedChannel = (cls: unknown): boolean => markerOf(cls) !== undefined;

type ChannelDecoratorOptions = Parameters<typeof Channel>[0];

/** `@Channel(options)` on a class made at run time (its handler is checked at run time, not by the compiler). */
const applyChannel = (cls: Class, options: ChannelDecoratorOptions): void => {
  (Channel(options) as (value: Class) => Class)(cls);
};

/** The class `ChannelSimulator.for(target, options)` returns: a `@Channel` of the target that waits for a reply. */
export function markedChannelOf(target: Class, options: ChannelSimulatorForOptions): Class {
  const marked = class {
    send(): Promise<ReturnType<typeof ChannelOutcome.awaitReply>> {
      return Promise.resolve(ChannelOutcome.awaitReply());
    }
  };
  Object.defineProperty(marked, SIMULATED, { value: { target, options } });
  applyChannel(marked, {
    name: options.name ?? `simulated-channel-for-${nameOf(target)}`,
    description: `Simulates the cards of ${nameOf(target)} in memory (for tests)`,
    target,
    ttl: options.ttl ?? seconds(3600),
    ...(options.timeout === undefined ? {} : { timeout: options.timeout }),
    ...(options.pollInterval === undefined ? {} : { pollInterval: options.pollInterval }),
  });
  return marked;
}

/** What a notice event carries of all of them. */
interface NoticeEvent {
  readonly pauseId: string;
  readonly deliveryId: string;
  readonly reason?: string;
  readonly expiresAt?: Date;
  readonly assignees?: readonly string[];
  readonly assigneeGroups?: readonly string[];
}

/** A class with the handler of a simulated channel: every `onPause*` hook tells the book. */
function handlerOf(book: CardBook, name: string, target: Class): Class {
  const told = (kind: NoticeOf["kind"], event: NoticeEvent, more: Partial<NoticeOf> = {}) => {
    book.noticed({ kind, pauseId: event.pauseId, deliveryId: event.deliveryId, event, ...more });
    return Promise.resolve();
  };
  return class {
    /** The test says which groups and organisation the person was verified in. */
    readonly verifies = { groups: true, orgs: true };
    send(ask: ChannelAsk<unknown>) {
      return Promise.resolve(book.receive(name, target, ask));
    }
    poll(): Promise<ChannelPollOutcome<unknown>> {
      return Promise.resolve(book.nextPoll(nameOf(target)));
    }
    onPauseClosed(event: NoticeEvent) {
      return told("closed", event, { status: event.reason });
    }
    onPauseAnswerNotTaken(event: NoticeEvent) {
      return told("answerNotTaken", event);
    }
    onPauseTimeoutChanged(event: NoticeEvent) {
      return told("timeoutChanged", event, { expiresAt: event.expiresAt });
    }
    onPauseExpiring(event: NoticeEvent) {
      return told("expiring", event);
    }
    onPauseReassigned(event: NoticeEvent) {
      const { assignees, assigneeGroups, expiresAt } = event;
      return told("reassigned", event, { assignees, assigneeGroups, expiresAt });
    }
    onPauseJoinFailed(event: NoticeEvent) {
      return told("joinFailed", event);
    }
  };
}

/** The pause target a channel class — a real `@Channel`, or one `for` made — serves. */
export function targetOfChannel(channel: Class): Class {
  const target = markerOf(channel)?.target ?? channelTargetOf(channel);
  if (target === undefined)
    throw new TestFailure({
      code: "test.channel-simulator-not-enabled",
      message: `${channel.name} is not a @Channel class`,
    });
  return target;
}

/** The simulated class of `channel`: its `@Channel` options as it declared them, no `deps`, a handler that tells `book`. */
export function simulatedClassOf(book: CardBook, channel: Class): Class {
  const target = targetOfChannel(channel);
  const meta = componentOf(channel);
  if (meta?.kind !== "channel") throw new TypeError(`${channel.name} is no @Channel class`);
  const options: ChannelDecoratorOptions = { ...meta.meta, deps: [] };
  const own = markerOf(channel)?.options;
  const served = handlerOf(book, options.name, target);
  applyChannel(served, {
    ...options,
    ...(own?.ttl === undefined ? {} : { ttl: own.ttl }),
    ...(own?.timeout === undefined ? {} : { timeout: own.timeout }),
    ...(own?.pollInterval === undefined ? {} : { pollInterval: own.pollInterval }),
  });
  return served;
}
