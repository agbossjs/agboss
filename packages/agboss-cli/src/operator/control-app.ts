import type {
  AnyTenantApp,
  ExecutionRole,
  PauseActor,
  ScheduleStatusRecord,
  SteerOptions,
  SteerOutput,
} from "@agboss/core";
import {
  changedSchedule,
  createAppWith,
  schedulesWithin,
  scheduleToChange,
  type ScheduleChange,
  type ScheduleChangeOutput,
  type ScheduleScope,
} from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { textOption, type CommandContext } from "../cli/context.js";
import { remoteClientOf } from "./open-surface.js";
import { remoteControlOf } from "./remote-control.js";
import { isRemote } from "./remote-options.js";

/** What `agboss holds`, `schedules`, `erase` and `snapshots` call of an application: this project's own, or the one behind `--remote` (#1626). */
export type ControlApp = Pick<
  AnyTenantApp,
  | "listHeld"
  | "liftHold"
  | "cancelHeld"
  | "eraseData"
  | "erasureStatus"
  | "cancelErasure"
  | "exportLiveSnapshots"
  | "activateBuild"
> & {
  /** As `app.steer`; a remote's actor is the token's, and the one given is who the user expects to be. */
  steer(
    threadId: string,
    options: Omit<SteerOptions, "actor"> & { readonly actor?: PauseActor | undefined },
  ): Promise<SteerOutput>;
  /** The schedules of a tenant, or of every one (#1615). */
  schedules(scope: ScheduleScope): Promise<readonly ScheduleStatusRecord[]>;
  /** One schedule of the tenant paused, resumed or triggered; of another tenant it is unknown, just as one that is not there. */
  changeSchedule(change: ScheduleChange): Promise<ScheduleChangeOutput>;
  close(): Promise<void>;
};

/** Whether the command is a build that works, or only reads or writes once (`InstanceDuty` of the core): it is said, never assumed. */
export interface Duty {
  readonly registersBuild: boolean;
  /** `Ingress` for a build that queues a run and takes none; any work when absent. */
  readonly role?: ExecutionRole;
}

/** The project's application, started as `agboss run` starts it. */
async function startedApp(
  context: CommandContext,
  { registersBuild, role }: Duty,
): Promise<ControlApp> {
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    registersBuild,
    ...(role === undefined ? {} : { role }),
  });
  return Object.assign(app, {
    schedules: (scope: ScheduleScope) => schedulesWithin(app, scope),
    changeSchedule: async (change: ScheduleChange) =>
      changedSchedule(app, change, await scheduleToChange(app, change)),
  });
}

/** The application the command acts on: the remote's when one is named, else the project's, started. */
export async function openControlApp(context: CommandContext, duty: Duty): Promise<ControlApp> {
  return isRemote(context)
    ? remoteControlOf(await remoteClientOf(context))
    : startedApp(context, duty);
}
