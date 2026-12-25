import type { PauseNoticeHub } from "../application/pause-notice-hub.js";
import type { ExecutionOutput } from "./types.js";

/** Who the instance tells of what happens to its executions. */
export interface InstanceListeners {
  /** The instance's pause notices (#940): each workflow's seam is made with them; absent = none. */
  readonly notices?: PauseNoticeHub;
  /** Hears the output of every pass of a root (#886, an eval attempt: `InstanceSeams.onPassEnded`). */
  readonly onPassEnded?: ((output: ExecutionOutput) => void) | undefined;
}
