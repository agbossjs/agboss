import { attachChannelInbound } from "../metrics/channel-metrics.js";
import type { PausedExecutionRepository } from "../infrastructure/paused-execution.repository.js";

/**
 * What `@agboss/core/channel-transport` reads of an application instance: kept beside the app and not on it, so no
 * method of `App` gives a channel message's clear reference to an operator or an application by accident.
 */
export interface ChannelSeam {
  readonly pauses: PausedExecutionRepository;
}

const seams = new WeakMap<object, () => ChannelSeam>();

/** Where an app's channel transports read from (internal: the instance, and a test's app that forwards to one). */
export function attachChannelSeam(app: object, seam: () => ChannelSeam): void {
  seams.set(app, seam);
}

/**
 * What a channel transport reads and counts on an instance: its pauses, and the meters `reportChannelInbound(app, …)`
 * counts on (#1612) when the instance has some.
 */
export function attachChannels(
  app: object,
  seam: ChannelSeam,
  onInbound: Parameters<typeof attachChannelInbound>[1] | undefined,
): void {
  attachChannelSeam(app, () => seam);
  if (onInbound !== undefined) attachChannelInbound(app, onInbound);
}

/** The seam of an app `createApp` or `testWith` made; a `TypeError` for any other object. */
export function channelSeamOf(app: object): ChannelSeam {
  const seam = seams.get(app);
  if (seam === undefined)
    throw new TypeError("not an application instance: pass the app that createApp(…) returned");
  return seam();
}
