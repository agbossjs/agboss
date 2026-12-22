import { lazyLoad } from "../infrastructure/clock.js";
import type { CancelThreadParts } from "./cancel-thread.js";
import { assertMayUnpause } from "./role-refusal.js";
import type { TreeMoves } from "./tree-move-types.js";
import type { OwnBuild } from "./own-build.js";
import type { WorkflowApp } from "./workflow-app.js";

/**
 * The controls of an execution from outside — cancel, stop, pause, unpause —, each loaded on its
 * first call: a cancel on another instance's execution leaves it a request (#360), a stop is a
 * cancel that undoes nothing (#1341b), a pause freezes the execution where it stands and an
 * unpause continues it (#1341c). A cancel undoes what a paused run did and an unpause continues it: both run the code
 * of a build, so an instance that registered none (#1465) refuses them; a stop and a pause only write marks,
 * and so does a steer (#1529) — its own `unpause` goes through the guarded one.
 */
export function interruptControlsOf(
  parts: CancelThreadParts,
  moves: TreeMoves,
  ownBuild?: Pick<OwnBuild, "assertRegistered">,
): Pick<WorkflowApp, "cancel" | "stop" | "pause" | "unpause" | "steer"> {
  const controls: Pick<WorkflowApp, "cancel" | "stop" | "pause" | "unpause"> = {
    cancel: async (threadId, options = {}) => {
      ownBuild?.assertRegistered();
      return (await lazyLoad(import("./cancel-thread.js"))).cancelThread(parts, threadId, options);
    },
    stop: async (threadId, options = {}) =>
      (await lazyLoad(import("./stop-thread.js"))).stopThread(parts, threadId, options),
    pause: async (threadId, options = {}) =>
      (await lazyLoad(import("./pause-thread.js"))).pauseThread(parts, threadId, options),
    unpause: async (threadId, options = {}) => {
      assertMayUnpause(parts.role);
      ownBuild?.assertRegistered();
      return (await lazyLoad(import("./unpause-thread.js"))).unpauseThread(
        { ...parts, moves },
        threadId,
        options,
      );
    },
  };
  return {
    ...controls,
    // #1529: a directive is a mark on the tree's fence row; its `unpause` lifts the freeze as `app.unpause` does
    steer: async (threadId, options) =>
      (await lazyLoad(import("./steer-thread.js"))).steerThread(
        { ...parts, unpause: controls.unpause },
        threadId,
        options,
      ),
  };
}
