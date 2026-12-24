import { PauseError } from "../../core/error-families/pause-errors.js";
import { isPauseTimeout } from "../../channels/channel-rules.js";
import {
  assigneesProblemOf,
  assignmentFrom,
  assignmentOf,
} from "../../channels/pause-assignment.js";
import type {
  PauseAssignee,
  PauseAssignment,
  PauseToolCallSummary,
  PauseTrailEntry,
} from "../../channels/pause-contexts.js";
import { isWorkingDuration } from "../../units/index.js";
import type { TimeSpan } from "../../units/working-time.js";
import type { PauseTarget } from "./pause-channel.js";

/**
 * The hooks of a pause target that run when its pause is opened (#1307): `assign` (who the pause is
 * for) and `resolveTimeout` (how long this pause waits). Their failures and their invalid answers
 * stop the opening with an error that names the target and the problem, never the hook's text or the
 * pause's data; nothing is recorded, so the step's re-entry asks again.
 */

/** Why a target's hook could not open a pause: names the target and the problem, never the pause's data. */
export class PauseHookError extends Error {
  override name = "PauseHookError";

  constructor(target: string, problem: string, options?: ErrorOptions) {
    super(`pause target ${target}: ${problem}`, options);
  }
}

/** What `assign` and `resolveTimeout` read of the pause being opened. */
export interface OpeningFacts {
  readonly input: Readonly<Record<string, unknown>>;
  readonly toolCall?: PauseToolCallSummary | undefined;
  readonly trail: readonly PauseTrailEntry[];
}

/**
 * `assign` of the target: whom the new pause is for. `undefined`: nobody in particular. An empty list is an error: a lookup
 * that found nobody on call must not open the pause to everybody.
 */
export async function assignedBy(
  target: Pick<PauseTarget, "name" | "assign">,
  facts: OpeningFacts,
): Promise<PauseAssignment> {
  if (target.assign === undefined) return {};
  let given: unknown;
  try {
    given = await target.assign({
      input: facts.input,
      ...(facts.toolCall === undefined ? {} : { toolCall: facts.toolCall }),
      trail: facts.trail,
    } as never);
  } catch (cause) {
    throw new PauseHookError(target.name, "its assign failed", { cause });
  }
  if (given === undefined) return {};
  const problem = assigneesProblemOf(given);
  if (problem !== undefined)
    throw new PauseHookError(target.name, `its assign gave a bad list: ${problem.reason}`);
  return assignmentFrom(given as readonly PauseAssignee[]);
}

/**
 * `resolveTimeout` of the target: this pause's wait over the declared `timeout`; `undefined`: the
 * declared one. A value that is no duration of at least `seconds(1)` is `PauseError.InvalidTimeout`;
 * working time without the target's calendar, or a plain wait for a target that reminds in working
 * time, is `PauseError.WorkingCalendar`.
 */
export async function resolvedTimeoutBy(
  target: Pick<PauseTarget, "name" | "resolveTimeout" | "calendar" | "remindBefore">,
  facts: OpeningFacts & PauseAssignment,
): Promise<TimeSpan | undefined> {
  if (target.resolveTimeout === undefined) return undefined;
  let given: unknown;
  try {
    given = await target.resolveTimeout({
      input: facts.input,
      ...assignmentOf(facts),
      ...(facts.toolCall === undefined ? {} : { toolCall: facts.toolCall }),
      trail: facts.trail,
    } as never);
  } catch (cause) {
    throw new PauseHookError(target.name, "its resolveTimeout failed", { cause });
  }
  if (given === undefined) return undefined;
  return checkedTimeout(target, given);
}

/** A resolved wait, checked against the target's calendar and reminder. */
export function checkedTimeout(
  target: Pick<PauseTarget, "name" | "calendar" | "remindBefore">,
  given: unknown,
): TimeSpan {
  if (!isPauseTimeout(given))
    throw new PauseError.InvalidTimeout({
      message: `pause target ${target.name}: its timeout is no duration of at least seconds(1)`,
    });
  if (isWorkingDuration(given) && target.calendar === undefined)
    throw new PauseError.WorkingCalendar({
      message: `pause target ${target.name}: its timeout counts working time but the target has no calendar`,
    });
  if (isWorkingDuration(target.remindBefore) && !isWorkingDuration(given))
    throw new PauseError.WorkingCalendar({
      message: `pause target ${target.name}: it reminds in working time, so its timeout must count working time`,
    });
  return given;
}
