import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { PausePages } from "./pause-page.js";

/**
 * What `@agboss/core/channel-transport` and the control plane's audit of an override read of an application instance: kept
 * beside the app and not on it, so no method of `App` gives a channel message's clear reference, or a pause's assignees past
 * the PII masks, to an operator or an application by accident.
 */
export interface ChannelSeam {
  readonly pauses: PausePages;
  /** Whether the application declares a `tenantContext`: a lookup then names its tenant, or every one of them. */
  readonly hasTenantContext: boolean;
  /** Why an answer recorded on the instance would never be continued; absent: a worker takes it. */
  readonly unansweredWhy?: string | undefined;
  /** Why the listener of `asked` cannot take an answer to a pause whose own channel this build has not; `undefined`: it has it. */
  readonly goneChannelOf: (pause: PauseRecord, asked: string) => Error | undefined;
}

const seams = new WeakMap<object, () => ChannelSeam>();

/** Where an app's channel transports read from (internal: the instance, and a test's app that forwards to one). */
export function attachChannelSeam(app: object, seam: () => ChannelSeam): void {
  seams.set(app, seam);
}

/** The seam of an app `createApp` or `testWith` made; a `TypeError` for any other object. */
export function channelSeamOf(app: object): ChannelSeam {
  const seam = seams.get(app);
  if (seam === undefined)
    throw new TypeError("not an application instance: pass the app that createApp(…) returned");
  return seam();
}
