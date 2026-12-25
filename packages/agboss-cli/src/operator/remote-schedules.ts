import type { ScheduleChange } from "@agboss/core/internal";
import type { ControlApp } from "./control-app.js";
import type { RemoteCall, RemoteClient } from "./remote-client.js";
import { bodyOf, paramsOf } from "./remote-values.js";

/** The schedules of the application behind a control plane (#1615, #1626). */

/** A change; whoever loses its answer reads the schedules: a trigger is asked again under its key, or it starts another run. */
const callOf = ({ action, name, actor, ...body }: ScheduleChange): RemoteCall => ({
  method: "POST",
  path: `/schedules/${encodeURIComponent(name)}/${action}`,
  check: { command: "schedules list" },
  command: "schedules",
  expectedActor: actor,
  body: bodyOf(body),
});

export const scheduleCalls = (
  client: RemoteClient,
): Pick<ControlApp, "schedules" | "changeSchedule"> => ({
  schedules: async (scope) => {
    const page: Readonly<Record<"items", Awaited<ReturnType<ControlApp["schedules"]>>>> =
      await client.call({ method: "GET", path: "/schedules", query: paramsOf(scope) });
    return page.items;
  },
  changeSchedule: (change) => client.call(callOf(change)),
});
