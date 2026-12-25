import {
  changedSchedule,
  scheduleToChange,
  schedulesWithin,
  type ScheduleAction,
  type ScheduleChangeOutput,
} from "../../app/schedule-operator.js";
import { keyTextRuleOf } from "../../core/key-text-rule.js";
import { changeOf, flagField, given, invalidBody, textField } from "./mutation-input.js";
import { queryOf } from "./query.js";
import {
  pathValue,
  type Change,
  type ChangeResult,
  type ChangeRoute,
  type ReadRoute,
  type RouteContext,
} from "./route-types.js";
import { scopeOf } from "./scope.js";

/**
 * The schedules' routes (#1615): read by every role, paused, resumed and triggered by an `operator`. The calls of the application
 * reach every tenant's schedules, so the tenant is held here: a schedule of another one is `404 schedule.unknown`.
 */

async function schedules(context: RouteContext): Promise<unknown> {
  queryOf(context.query, { own: ["tenantId", "allTenants"] });
  return { items: await schedulesWithin(context.app, scopeOf(context)) };
}

/** What a body says besides its tenant and `dryRun`, by action: any other field is refused. */
const OWN_FIELDS: Readonly<Record<ScheduleAction, readonly string[]>> = {
  pause: ["reason"],
  resume: ["catchUp"],
  trigger: ["idempotencyKey"],
};

/** The operator's key: refused here for what is no key, or the refusal would read as a change that may have been made. Never repeated in it. */
function keyField(body: Readonly<Record<string, unknown>>): string | undefined {
  const key = textField(body, "idempotencyKey");
  if (key !== undefined && keyTextRuleOf(key) !== undefined)
    throw invalidBody("idempotencyKey is not a valid key");
  return key;
}

const change =
  (action: ScheduleAction) =>
  async (context: RouteContext): Promise<Change> => {
    const { body, tenant } = await changeOf(context, [...OWN_FIELDS[action], "dryRun"]);
    const asked = {
      action,
      name: pathValue(context, "name"),
      ...tenant,
      ...given({
        dryRun: flagField(body, "dryRun"),
        reason: textField(body, "reason"),
        catchUp: flagField(body, "catchUp"),
        idempotencyKey: keyField(body),
      }),
      actor: context.principal.actor,
    };
    const { app } = context;
    const schedule = await scheduleToChange(app, asked);
    let output: ScheduleChangeOutput | undefined;
    return {
      tenantId: schedule.tenantId,
      target: { schedule: schedule.name },
      isDryRun: asked.dryRun === true,
      // the run a trigger started: what an operator looks for when its answer was lost
      result: (): ChangeResult =>
        output?.dryRun === false && output.execution !== undefined
          ? { executionId: output.execution.executionId }
          : {},
      run: async () => {
        output = await changedSchedule(app, asked, schedule);
        return output;
      },
    };
  };

const changeRoute = (action: ScheduleAction): ChangeRoute => ({
  method: "POST",
  path: `/schedules/:name/${action}`,
  capability: "operate",
  action: `schedules.${action}`,
  plan: change(action),
});

export const SCHEDULE_ROUTES: readonly (ChangeRoute | ReadRoute)[] = [
  { method: "GET", path: "/schedules", capability: "read", handle: schedules },
  changeRoute("pause"),
  changeRoute("resume"),
  changeRoute("trigger"),
];
