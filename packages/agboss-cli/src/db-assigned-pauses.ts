import { PauseRespondent, PauseStatus, type ListedPause, type PauseAssignment } from "@agboss/core";
import { assignmentShown } from "./cli/assignment.js";
import type { CommandContext } from "./cli/context.js";
import { openLocalOperatorSurface } from "./operator/local-surface.js";
import type { OperatorSurface } from "./operator/operator-surface.js";
import { reasonOf } from "./operator/redact.js";

/**
 * What `agboss db check` says of the open pauses that name assignees (#1520): only a person named there may answer one, so a
 * pause opened by an earlier build for the id of a chat or a team, as a plain text, waits for nobody. The build cannot tell
 * such an id from a person's; it lists them for whoever upgrades. Told, never a failure of the check.
 */

/** An open pause as the check lists it: by its key, never the id that answers it. */
export interface AssignedPause extends PauseAssignment {
  readonly pauseKey: string;
  readonly tenantId: string;
  readonly target: string;
  readonly channel?: string;
}

/** The pauses found; `more`: there are others past `MAX_LISTED`. */
export interface AssignedPauses {
  readonly items: readonly AssignedPause[];
  readonly more: boolean;
}

/** The most pauses one check lists. */
export const MAX_LISTED = 100;
const PAGE = 100;

const isNamingPersons = (pause: ListedPause): boolean =>
  pause.respondent !== PauseRespondent.Owner && pause.assignees !== undefined;

const shownOf = (pause: ListedPause): AssignedPause => ({
  pauseKey: pause.pauseKey,
  tenantId: pause.tenantId,
  target: pause.target,
  ...(pause.channel === undefined ? {} : { channel: pause.channel }),
  ...assignmentShown(pause),
});

/** The open pauses of every tenant that name persons, oldest first, at most `MAX_LISTED`. */
export async function assignedPausesIn(
  surface: Pick<OperatorSurface, "listPauses">,
): Promise<AssignedPauses> {
  const items: AssignedPause[] = [];
  let cursor: string | undefined;
  do {
    const page = await surface.listPauses({
      allTenants: true,
      status: PauseStatus.Pending,
      limit: PAGE,
      ...(cursor === undefined ? {} : { cursor }),
    });
    items.push(...page.items.filter(isNamingPersons).map(shownOf));
    cursor = page.nextCursor;
  } while (cursor !== undefined && items.length <= MAX_LISTED);
  return {
    items: items.slice(0, MAX_LISTED),
    more: items.length > MAX_LISTED || cursor !== undefined,
  };
}

const HELP =
  "only a person named there may answer each. One that names a chat, a channel or a team as a plain id can be answered by nobody: reassign it (agboss pauses list --all-tenants --include-pause-ids, then agboss pauses reassign <pauseId> --assignee-group <id> --any-assignee --answered-by <you> --yes), or give its target a permitAnswer, which decides alone";

/** Lists them and says what to do; nothing when there are none. */
export function sayAssigned(context: CommandContext, { items, more }: AssignedPauses): void {
  if (items.length === 0) return;
  context.say(`${String(items.length)}${more ? "+" : ""} open pause(s) name assignees: ${HELP}`);
  for (const pause of items)
    context.say(
      `  ${pause.pauseKey}  ${pause.target}${pause.channel === undefined ? "" : ` (${pause.channel})`}  ${(pause.assignees ?? []).join(", ")}`,
    );
}

/** Reads them from the application's stores and tells them; `undefined`, and said so, when they cannot be read. */
export async function assignedPausesTold(
  context: CommandContext,
): Promise<AssignedPauses | undefined> {
  try {
    const surface = await openLocalOperatorSurface(context, { registersBuild: false });
    try {
      const found = await assignedPausesIn(surface);
      sayAssigned(context, found);
      return found;
    } finally {
      await surface.close();
    }
  } catch (error) {
    context.say(
      `the open pauses that name assignees could not be listed (${reasonOf(error)}): agboss pauses list --all-tenants shows them`,
    );
    return undefined;
  }
}
