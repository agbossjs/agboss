import type { ResolvedAskMissingInput } from "../application/hold-policy.js";
import { nameOf } from "../components/name-of.js";
import { spanLabel } from "../units/duration-label.js";

/**
 * The resolved ask of a workflow (#1571, `holdPolicy["required-input-missing"].ask`) as `agboss describe` tells it:
 * on or off after the application's and the workflow's levels merged, through which channel, for whom and how long.
 */
export interface DescribedHoldAsk {
  /** Whether a node's missing required input is asked of a person before the tree is held. */
  readonly enabled: boolean;
  /** The `@Channel`'s name; absent when none is named at any level. */
  readonly channel?: string;
  /** Who the ask is for: its channel's `assignees`. */
  readonly assignees: readonly string[];
  /** How long it waits (ms); absent: the target's own. */
  readonly timeout?: number;
  /** The levels that named a channel beside `enabled: false` (`[ask.channel-ignored]`). */
  readonly channelIgnoredAt?: readonly string[];
}

/** The workflow's ask as data: off when it has none. */
export function describedHoldAskOf(ask: ResolvedAskMissingInput | undefined): DescribedHoldAsk {
  if (ask === undefined) return { enabled: false, assignees: [] };
  return {
    enabled: ask.enabled,
    ...(ask.channel === undefined ? {} : { channel: nameOf(ask.channel) }),
    assignees: ask.assignees,
    ...(ask.timeout === undefined ? {} : { timeout: ask.timeout }),
    ...(ask.channelIgnoredAt === undefined ? {} : { channelIgnoredAt: ask.channelIgnoredAt }),
  };
}

/** `hold ask: on via ops-ask-channel · assignees desk · timeout 30m`, or `hold ask: off`. */
export function holdAskLine(ask: ResolvedAskMissingInput | undefined): string {
  const told = describedHoldAskOf(ask);
  const ignored =
    told.channelIgnoredAt === undefined
      ? ""
      : ` (channel ignored at ${told.channelIgnoredAt.join(", ")}: enabled: false)`;
  if (!told.enabled) return `hold ask: off${ignored}`;
  const parts = [
    ["on via", told.channel].join(" "),
    ...(told.assignees.length === 0 ? [] : [`assignees ${told.assignees.join(", ")}`]),
    ...(told.timeout === undefined ? [] : [`timeout ${spanLabel(told.timeout)}`]),
  ];
  return `hold ask: ${parts.join(" · ")}${ignored}`;
}
