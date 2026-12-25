import { channelSeamOf } from "../../app/channel-seam.js";
import { pausePageIn } from "../../app/pause-page.js";
import type { PauseRecord } from "../../infrastructure/pause-record.js";
import { flagField, type NamedTenant } from "./mutation-input.js";
import type { ChangeTarget, RouteContext } from "./route-types.js";
import { requireCapability } from "./scope.js";

/**
 * `anyAssignee` of a pause's change (#1626, #1520): an operator acts on a pause that is assigned to somebody else. It needs
 * `override-assignee` beside the route's own `operate`; no role gives it, `admin` neither. It passes over the organisation the pause
 * names and the one its channel serves too. `anyOrg` is no field of any route.
 */

/** An override as the change carries it: what its audit entries say, and the persons they name by a pseudonym. */
export interface AssigneeOverride {
  readonly about: ChangeTarget;
  readonly bypasses?: readonly string[];
}

/** What of the pause an override passed over by its id: the channel stands for the organisation it serves, which no record holds. */
const passedOver = ({ assigneeGroups, assigneeOrgId, channel }: PauseRecord): ChangeTarget => ({
  ...(assigneeGroups === undefined
    ? {}
    : {
        bypassedAssigneeGroups: assigneeGroups,
        bypassedAssigneeGroupCount: assigneeGroups.length,
      }),
  ...(assigneeOrgId === undefined ? {} : { bypassedOrgId: assigneeOrgId }),
  ...(channel === undefined ? {} : { bypassedChannel: channel }),
});

/**
 * The override a request asks for, or `undefined` when it asks for none (`anyAssignee: false` is none). Whom it passes over is read
 * before anything changes, as the pause is then: a read that fails refuses the change, a pause that is not open names nobody and
 * the application refuses it. The record is read as it is stored: through `app.listPauses` the PII policies could make two persons one,
 * and the ids go into the pseudonymizer only. `403 control.capability-forbidden` without the grant, a dry run's too.
 */
export async function overrideOf(
  context: RouteContext,
  body: Readonly<Record<string, unknown>>,
  pauseId: string,
  tenant: NamedTenant,
): Promise<AssigneeOverride | undefined> {
  if (flagField(body, "anyAssignee") !== true) return undefined;
  requireCapability(context, "override-assignee");
  const { pauses } = channelSeamOf(context.app);
  const { pauses: found } = await pausePageIn(pauses, { ...tenant, pauseId, limit: 1 });
  const [pause] = found;
  if (pause === undefined) return { about: { anyAssignee: true } };
  const { assignees } = pause;
  return {
    about: { anyAssignee: true, ...passedOver(pause) },
    ...(assignees === undefined ? {} : { bypasses: assignees }),
  };
}
