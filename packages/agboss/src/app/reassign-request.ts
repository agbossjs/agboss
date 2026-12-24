import { definedFields } from "../core/defined-fields.js";
import { keyTextRuleOf } from "../core/errors.js";
import { type DtoIssue, invalidDto } from "../dto/errors.js";
import { assigneesProblemOf } from "../channels/pause-assignment.js";
import type { PauseAssignee } from "../channels/pause-contexts.js";
import { isPauseTimeout } from "../channels/channel-rules.js";
import type { Class } from "../components/injection.js";
import { spanText } from "../units/working-time.js";
import type { ReassignPauseRequest } from "./reassign-types.js";

/** The checks of a reassignment's request (#946, #1307d): split from `pause-reassignment.ts`. */

export function reject(issues: readonly DtoIssue[]): never {
  throw invalidDto({ dto: "ReassignPauseRequest", issues });
}

/** The longest reason, in characters. */
export const MAX_REASON = 500;

/**
 * The assignees of a request, checked: one to 100 persons and groups, none twice. An expiry's list has at least one; a
 * call's may be empty (`allowEmpty`: it releases the pause back to nobody).
 */
export function assigneesOf(given: unknown, allowEmpty = false): readonly PauseAssignee[] {
  if (allowEmpty && Array.isArray(given) && given.length === 0) return [];
  const problem = assigneesProblemOf(given);
  if (problem !== undefined) {
    const at = problem.index === undefined ? "" : `[${String(problem.index)}]`;
    reject([{ path: `.assignees${at}`, reason: problem.reason }]);
  }
  return given as readonly PauseAssignee[];
}

/** `anyOrg` of a request, checked: `true` or nothing, and never beside assignees that name an organisation. */
export function anyOrgOf(request: unknown): true | undefined {
  const anyOrg = readOf(request, "anyOrg");
  if (anyOrg === undefined || anyOrg === false) return undefined;
  if (anyOrg !== true) return reject([{ path: ".anyOrg", reason: "anyOrg is true or absent" }]);
  const assignees = readOf(request, "assignees");
  if (Array.isArray(assignees) && assignees.some((one) => readOf(one, "orgId") !== undefined))
    return reject([{ path: ".anyOrg", reason: "give an assignee's orgId or anyOrg, not both" }]);
  return anyOrg;
}

/** What a request names besides the pause: a class, a component name (a key's text, #1624), or nothing. */
function classOf(request: unknown, field: "target" | "channel"): Class | string | undefined {
  const given: unknown =
    typeof request === "object" && request !== null ? Reflect.get(request, field) : undefined;
  if (given === undefined) return undefined;
  if (typeof given === "string") {
    if (given !== "" && keyTextRuleOf(given) === undefined) return given;
    return reject([
      {
        path: `.${field}`,
        reason: `the ${field} is a class, or its component name as a non-empty key's text`,
      },
    ]);
  }
  if (typeof given !== "function")
    return reject([
      { path: `.${field}`, reason: `the ${field} is a class, as decorated, or its component name` },
    ]);
  return given as Class;
}

/** What a request holds under `field`, when it is an object. */
const readOf = (request: unknown, field: string): unknown =>
  typeof request === "object" && request !== null ? Reflect.get(request, field) : undefined;

/** The request's `timeout`, checked: a duration or nothing. */
function timeoutOf(request: unknown): ReassignPauseRequest["timeout"] {
  const timeout = readOf(request, "timeout");
  if (timeout !== undefined && !isPauseTimeout(timeout))
    reject([
      {
        path: ".timeout",
        reason: `${spanText(timeout)} is no duration — a positive finite one of at least seconds(1), like hours(24) or workHours(8)`,
      },
    ]);
  return timeout;
}

/** The request's `reason`, checked: a non-blank text of at most `MAX_REASON` characters, or nothing. */
function reasonOf(request: unknown): string | undefined {
  const reason = readOf(request, "reason");
  if (reason === undefined) return undefined;
  if (typeof reason !== "string" || reason.trim() === "" || reason.length > MAX_REASON)
    reject([
      {
        path: ".reason",
        reason: `a reason is a non-blank text of at most ${String(MAX_REASON)} characters`,
      },
    ]);
  return reason;
}

/** The request as an untyped (JS) caller may pass it, checked: a pause id, where to, who for, how long, a reason. */
export function checked(request: unknown): ReassignPauseRequest {
  const pauseId = readOf(request, "pauseId");
  if (typeof pauseId !== "string" || pauseId === "")
    reject([{ path: ".pauseId", reason: "a pause's id is a non-empty text" }]);
  const given = readOf(request, "assignees");
  return {
    pauseId,
    ...definedFields({
      assignees: given === undefined ? undefined : assigneesOf(given, true),
      anyOrg: anyOrgOf(request),
      timeout: timeoutOf(request),
      target: classOf(request, "target"),
      channel: classOf(request, "channel"),
      reason: reasonOf(request),
    }),
  };
}
