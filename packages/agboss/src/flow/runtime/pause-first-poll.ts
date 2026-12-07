import { firstPollAt, isPollDelay } from "../../channels/channel-polling.js";
import type { Clock } from "../../infrastructure/clock.js";
import type { FrameworkLog } from "../../infrastructure/logger.js";
import type { PauseChannel } from "./pause-channel.js";

/**
 * When the first poll of a pause whose `send` returned is due (#1492): `undefined` for a channel never polled.
 * A `nextPollIn` that is no finite positive duration is told (`pause.poll-invalid-outcome`) and the channel's
 * `pollInterval` is used: a bad hint never fails a send that succeeded.
 */
export function firstPollOf(
  site: { readonly clock: Clock; readonly log?: FrameworkLog | undefined },
  channel: PauseChannel | undefined,
  nextPollIn?: unknown,
): Date | undefined {
  if (nextPollIn !== undefined && !isPollDelay(nextPollIn) && channel !== undefined)
    site.log?.warn(
      "pause.poll-invalid-outcome",
      `channel ${channel.name}: nextPollIn of send() is no finite positive duration; its pollInterval is used`,
    );
  return firstPollAt(channel, site.clock.now(), nextPollIn);
}
