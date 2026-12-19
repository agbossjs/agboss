import { unsettledTaskPin } from "../infrastructure/a2a-task-pin.js";
import type { Infrastructure } from "../infrastructure/contracts.js";
import type { PinnedRun } from "../turns/index.js";
import { clockPartsOf } from "./app-deps-parts.js";

/**
 * What a workflow's deps keep of the infrastructure for its runs: the clocks (#884) and the pin of a run's Turn an
 * unsettled A2A task still reads, which the sliding window of an active thread keeps (#1661).
 */
export const runPartsOf = (
  infrastructure: Pick<Infrastructure, "clock" | "businessClock" | "a2aTasks">,
): ReturnType<typeof clockPartsOf> & { readonly isRunPinned: PinnedRun } => ({
  ...clockPartsOf(infrastructure),
  isRunPinned: unsettledTaskPin(infrastructure.a2aTasks),
});
