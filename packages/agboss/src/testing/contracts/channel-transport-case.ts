import { expect } from "vitest";
import type { FakeTransportApp } from "./channel-transport-app.js";
import {
  TRANSPORT_PAUSE,
  TransportDelivery,
  type ChannelTransportHarness,
  type ChannelTransportTarget,
  type TransportAnswer,
  type TransportChannel,
  type TransportUser,
} from "./channel-transport-data.js";
import type { VirtualClock } from "../clock.js";

/** What a case of `channelTransportContract` is made of (#1520): split from `channel-transport.cases.ts`. */

/** What one case works with. */
export interface TransportCase {
  readonly harness: ChannelTransportHarness;
  readonly app: FakeTransportApp;
  readonly clock: VirtualClock;
  readonly target: ChannelTransportTarget;
}

/** One case, and — for a notice — the hook it needs (a channel without it skips the case, saying so). */
export interface ChannelTransportCase {
  readonly name: string;
  readonly hook?: keyof TransportChannel;
  /** Why the case does not apply to `target` (its webhook is authenticated the other way); absent: it applies. */
  readonly skipWhen?: (target: ChannelTransportTarget) => string | undefined;
  readonly run: (one: TransportCase) => Promise<void>;
}

/**
 * What the person reads of a failure that may pass: nothing where the vendor delivers the answer again, and one text at once where
 * it does not. `isReadAgain`: with no inbound port, where a transport may keep the answer and read it again, and say nothing.
 */
export function expectPassingTold({ harness, target }: TransportCase, isReadAgain = false): void {
  const { length } = harness.told();
  if (target.neverRedelivers !== true)
    expect(harness.told(), "the person was told their answer was refused").toStrictEqual([]);
  else if (isReadAgain) expect(length, "the person was told twice").toBeLessThanOrEqual(1);
  else expect(length, "nobody tries again, and the person was not told, or twice").toBe(1);
}

export const answerBy = (
  user: TransportUser,
  delivery = TransportDelivery.OnCard,
  approve = true,
): TransportAnswer => ({
  pauseId: TRANSPORT_PAUSE,
  approve,
  user,
  delivery,
});
