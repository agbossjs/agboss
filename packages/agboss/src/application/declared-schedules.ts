import type { BuiltApp } from "../app/create-app.js";
import { pauseCalendarOf } from "../calendar/calendar-source.js";
import { declarationOf } from "../flow/decorators/declaration.js";
import type { WorkflowStartOptions } from "../flow/decorators/workflow-start.js";
import { definedOf } from "../infrastructure/clock.js";
import { declaredScheduleOf, type DeclaredSchedule } from "../schedules/declared-schedule.js";
import { startsOf } from "../schedules/schedule-input-rules.js";
import type { ScheduleMeta, ScheduleTick } from "../schedules/schedule.decorator.js";
import type { AssembledApplication } from "./assemble.js";

/** The instance of the schedule's class, as the container made it; its `buildInput` when it has one. */
const buildInputOf = (instance: unknown): ((tick: ScheduleTick) => unknown) | undefined => {
  const { buildInput } = instance as { buildInput?: (tick: ScheduleTick) => unknown };
  return buildInput === undefined ? undefined : (tick) => buildInput.call(instance, tick);
};

/** The schedules the build declares, their profile's changes included, by name. */
export function declaredSchedulesOf(
  assembled: AssembledApplication,
  workflows: readonly BuiltApp[],
): ReadonlyMap<string, DeclaredSchedule> {
  const starts = startsOf({ workflows: assembled.workflows.map((one) => one.graph.type) });
  const built = new Map(workflows.map((one) => [one.deps.config.name, one]));
  const declared = new Map<string, DeclaredSchedule>();
  for (const cls of assembled.schedules) {
    const meta: ScheduleMeta | undefined = assembled.componentOptions.scheduleMetaOf(cls);
    if (meta === undefined) continue;
    const workflow = definedOf(starts.get(meta.start), "a schedule's start is in a workflow");
    const { container } = definedOf(built.get(workflow), "each workflow of a start is built").deps;
    const { name, input } = declarationOf(meta.start)?.options as WorkflowStartOptions;
    declared.set(
      meta.name,
      declaredScheduleOf({
        ...{ meta, workflow, start: name, startInput: input },
        calendar: pauseCalendarOf(meta.calendar, (one) => container.get(one)),
        buildInput: buildInputOf(container.get(cls)),
      }),
    );
  }
  return declared;
}
