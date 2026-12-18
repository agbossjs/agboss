import type { WorkflowDepsParts } from "./app-deps.js";
import type { CancelThreadParts } from "./cancel-thread.js";

/**
 * What `app.cancel` and its sisters take of a workflow's app: its parts, the durable root queue and the instance's role (#1614).
 * Kept out of `cancel-thread.ts`, which is loaded when the first cancel asks for it (as it always was): the app is built with
 * these parts, and loading the cancel with it would change when a cancel reaches its tree's mark.
 */
export const cancelPartsOf = (
  base: Omit<CancelThreadParts, "rootQueue" | "role">,
  parts: Pick<WorkflowDepsParts, "infrastructure" | "ownBuild">,
): CancelThreadParts => ({
  ...base,
  rootQueue: parts.infrastructure.rootQueue,
  role: parts.ownBuild?.sources.role,
});
