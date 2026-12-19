import type { OwnBuild } from "../app/own-build.js";
import type { PauseNoticeHub } from "./pause-notice-hub.js";
import type { PauseTimers } from "./pause-timers.js";

/** The timers' stop: the notices settled, then no beat (#1465). */
export const stoppedTimersOf =
  (
    timers: PauseTimers,
    parts: { readonly ownBuild?: OwnBuild | undefined } & { readonly notices: PauseNoticeHub },
  ) =>
  async (): Promise<void> => {
    await timers.stop();
    await parts.notices.settled();
    await parts.ownBuild?.retire();
  };
