import type { Class } from "../components/injection.js";
import type { ProviderModule } from "../components/container/registrations.js";
import { componentOf } from "../components/metadata.js";
import { violation, type RuleViolation } from "../graph/rule-error.js";
import { MIN_POLL_INTERVAL } from "./channel-polling.js";
import { channelsOf } from "./channel-rules.js";
import { targetsOfUses, type ChannelUse } from "./discovery.js";

/**
 * The assembly rules of a channel's polling (#1492): a channel with a `poll` method declares how often it is asked
 * (`[channel.poll-interval-required]`), one that declares `pollInterval` or `maxPollInterval` has the method
 * (`[channel.poll-handler-missing]`), and the numbers are usable — an interval of at least `seconds(5)`, a ceiling that is
 * no shorter (`[channel.poll-interval-too-short]`). All violations at once; the channels checked are those that serve a
 * pause target of the workflow.
 */

/** Whether `value` is a finite number of milliseconds. */
const isFiniteNumber = (value: unknown): value is number => Number.isFinite(value);

function hasPoll(channel: Class): boolean {
  return typeof Reflect.get(channel.prototype as object, "poll") === "function";
}

/** What a channel declares of its polling. */
interface Declared {
  readonly name: string;
  readonly hasPoll: boolean;
  readonly pollInterval: unknown;
  readonly maxPollInterval: unknown;
}

/** `[channel.poll-interval-required]` and `[channel.poll-handler-missing]`: the method and its settings go together. */
function pairingViolation({ name, hasPoll, pollInterval, maxPollInterval }: Declared) {
  const declares = pollInterval !== undefined || maxPollInterval !== undefined;
  if (hasPoll && pollInterval === undefined)
    return violation(
      "channel.poll-interval-required",
      `channel ${name} has a poll method but no pollInterval — declare how often it is asked, like pollInterval: minutes(2)`,
      [name],
    );
  if (!hasPoll && declares)
    return violation(
      "channel.poll-handler-missing",
      `channel ${name} declares pollInterval or maxPollInterval but has no poll method — add poll(ask), or take the setting out`,
      [name],
    );
  return undefined;
}

/** `[channel.poll-interval-too-short]`: the interval is at least `seconds(5)` and the ceiling no shorter than it. */
function paceViolation({ name, pollInterval, maxPollInterval }: Declared) {
  const isShort =
    pollInterval !== undefined &&
    (!isFiniteNumber(pollInterval) || pollInterval < MIN_POLL_INTERVAL);
  if (isShort)
    return violation(
      "channel.poll-interval-too-short",
      `channel ${name}: pollInterval is not a duration of at least seconds(5) — a poll asks an external system, keep it to a pace it can bear`,
      [name],
    );
  const isBelow =
    maxPollInterval !== undefined &&
    (!isFiniteNumber(maxPollInterval) ||
      (isFiniteNumber(pollInterval) && maxPollInterval < pollInterval));
  if (!isBelow) return undefined;
  return violation(
    "channel.poll-interval-too-short",
    `channel ${name}: maxPollInterval is shorter than pollInterval — the ceiling of the failure backoff cannot be below the interval`,
    [name],
  );
}

/** The violations of one channel class; none for a class that is no `@Channel`. */
function channelViolations(channel: Class): RuleViolation[] {
  const component = componentOf(channel);
  if (component?.kind !== "channel") return [];
  const { name, pollInterval, maxPollInterval } = component.meta;
  const declared = { name, hasPoll: hasPoll(channel), pollInterval, maxPollInterval };
  const paired = pairingViolation(declared);
  if (paired !== undefined) return [paired];
  const paced = paceViolation(declared);
  return paced === undefined ? [] : [paced];
}

/** The polling rules of each of `channels`. */
export const pollViolationsOf = (channels: Iterable<Class>): RuleViolation[] =>
  [...channels].flatMap(channelViolations);

/** The polling rules of the channels that serve the pause targets of `uses`. */
export function channelPollViolations(
  uses: readonly ChannelUse[],
  modules: readonly ProviderModule[],
): RuleViolation[] {
  const channels = new Set(
    targetsOfUses(uses).flatMap(({ target }) => channelsOf(target, modules)),
  );
  return pollViolationsOf(channels);
}
