import { counter, histogram, type MetricSpec } from "./metric-spec.js";

/** The `@Channel` transport metrics (#1612); part of `METRICS`. */

/** The bounds, in seconds, of a channel's delivery or an inbound event: 10 ms to 30 s. */
export const CHANNEL_DURATION_BUCKETS: readonly number[] = [
  0.01, 0.025, 0.05, 0.1, 0.25, 0.5, 1, 2.5, 5, 15, 30,
];

/** What the framework asks a channel to do. */
export const CHANNEL_KINDS = ["ask", "notice", "poll"] as const;
export type ChannelKind = (typeof CHANNEL_KINDS)[number];

/** How a delivery ended. */
export const CHANNEL_OUTCOMES = [
  "await-reply",
  "decided",
  "delivered",
  "no-answer",
  "failed",
  "timed-out",
] as const;
export type ChannelOutcome = (typeof CHANNEL_OUTCOMES)[number];

export const CHANNEL_METRICS = {
  channelDeliveries: counter(
    "agboss.instance.channels.deliveries",
    "{delivery}",
    "Outbound calls to a `@Channel` made on the instance (#1612), by channel, kind (ask, notice, poll) and outcome",
    ["channel", "kind", "outcome"],
  ),
  channelDeliveryDuration: histogram(
    "agboss.instance.channels.delivery.duration",
    "s",
    "How long an outbound call to a `@Channel` took (#1612), by channel and kind",
    ["channel", "kind"],
    CHANNEL_DURATION_BUCKETS,
  ),
  channelInbound: counter(
    "agboss.instance.channels.inbound",
    "{event}",
    "Inbound events a channel's webhook, socket or bot poll reported through `reportChannelInbound` (#1612), by channel (`unknown` when not declared), transport and outcome",
    ["channel", "transport", "outcome"],
  ),
  channelInboundDuration: histogram(
    "agboss.instance.channels.inbound.duration",
    "s",
    "How long an inbound channel event took to handle (#1612), by channel and transport",
    ["channel", "transport"],
    CHANNEL_DURATION_BUCKETS,
  ),
} as const satisfies Readonly<Record<string, MetricSpec>>;
