import { lazyLoad } from "../infrastructure/clock.js";
import { unsealErrorOf } from "./hold-reason.js";
import { checkpointStateOf, EMPTY_STATE, type RecordedState } from "./execution-history.js";
import type { AppDeps } from "./app-deps.js";
import type { TreeState } from "./tree-move-types.js";

/** Whether the root's checkpoint cannot be unsealed (#1401): no key opens a value of it. Any other failure is not this. */
export async function isCheckpointUnreadable(deps: AppDeps, state: TreeState): Promise<boolean> {
  try {
    await checkpointStateOf(deps, state);
    return false;
  } catch (error) {
    return unsealErrorOf(error) !== undefined;
  }
}

/**
 * What a kept record is made of: the checkpoint's values, or — when no key opens them — none and the flag
 * `checkpointUnreadable` (#1458: `app.stop` is the escape hatch when a key is lost for good, so the execution
 * still ends with a header-only record).
 */
export async function keptValuesOf(
  deps: AppDeps,
  state: TreeState,
): Promise<{
  readonly values: RecordedState;
  readonly flag: { readonly checkpointUnreadable?: true };
}> {
  if (await isCheckpointUnreadable(deps, state))
    return { values: EMPTY_STATE, flag: { checkpointUnreadable: true } };
  const { spentStateOf } = await lazyLoad(import("./lost-attempt.js"));
  return { values: await spentStateOf(deps, state), flag: {} };
}
