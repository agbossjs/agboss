import { noticesWritten, recipientsIn } from "../../pause/index.js";
import { pauseTallyOf } from "../../pause/pause-tally.js";
import type { PauseRecord } from "../../infrastructure/pause-record.js";
import { firstPollAt } from "../../channels/channel-polling.js";
import type { PauseChannel } from "./pause-channel.js";
import type { PauseStepSite } from "./pause-open.js";

/** The pause's channel was asked and the step's own write lost: marks it sent, writing its `opened` (and a change's `reassigned`). */
export async function markAsked(
  site: PauseStepSite,
  pause: PauseRecord,
  channel: PauseChannel | undefined,
): Promise<void> {
  await site.pauses.markSentByTenantIdAndPauseId(
    pause.tenantId,
    pause.pauseId,
    recipientsIn(site, pause),
    undefined,
    // the channel was asked by this pass and said nothing the store kept: its first poll is due after its interval
    firstPollAt(channel, site.clock.now()),
  );
  noticesWritten(site);
  pauseTallyOf(site)?.opened(pause);
}
