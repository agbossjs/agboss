/**
 * The inbound seam of a channel's metrics (#1612): `@agboss/{slack,telegram,github}` and the cloud HTTP
 * adapter tell what their webhook, socket or bot poll received. Nothing here loads OpenTelemetry: the
 * instance's recording is attached only when it was given a `meterProvider`.
 */

/** How the event reached the channel. */
export type ChannelInboundTransport = "webhook" | "socket" | "bot-poll";

/** What became of it. */
export type ChannelInboundOutcome =
  "accepted" | "duplicate" | "ignored" | "unauthorized" | "failed";

/** One inbound event, as plain data: names and seconds, never a payload, an id or a person. */
export interface ChannelInboundReport {
  readonly channel: string;
  readonly transport: ChannelInboundTransport;
  readonly outcome: ChannelInboundOutcome;
  readonly durationSeconds: number;
}

const recorders = new WeakMap<object, (report: ChannelInboundReport) => void>();

/** Where an app's inbound reports go (internal: the instance, when it has a meter provider). */
export function attachChannelInbound(
  app: object,
  record: (report: ChannelInboundReport) => void,
): void {
  recorders.set(app, record);
}

/**
 * Records an inbound channel delivery on `app`'s meter when `meterProvider` is active; a no-op
 * otherwise. `channel` is checked against the application's declared `@Channel` names (`"unknown"`
 * if undeclared). Never throws: a failing exporter is a warning, never the webhook's failure.
 */
export function reportChannelInbound(app: object, report: ChannelInboundReport): void {
  recorders.get(app)?.(report);
}
