import type { AnyTenantApp, PauseActor, SteerOptions, SteerOutput } from "@agboss/core";
import { createAppWith } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { textOption, type CommandContext } from "../cli/context.js";
import { remoteClientOf } from "./open-surface.js";
import { remoteControlOf } from "./remote-control.js";
import { isRemote } from "./remote-options.js";

/** What `agboss holds`, `erase` and `snapshots` call of an application: this project's own, or the one behind `--remote` (#1626). */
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
  close(): Promise<void>;
};

/** Whether the command is a build that works, or only reads or writes once (`InstanceDuty` of the core): it is said, never assumed. */
interface Duty {
  readonly registersBuild: boolean;
}

/** The project's application, started as `agboss run` starts it. */
async function startedApp(context: CommandContext, { registersBuild }: Duty): Promise<ControlApp> {
  const { application } = await loadCliApplication(context);
  const app = await createAppWith(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    registersBuild,
  });
  return app;
}

/** The application the command acts on: the remote's when one is named, else the project's, started. */
export async function openControlApp(context: CommandContext, duty: Duty): Promise<ControlApp> {
  return isRemote(context)
    ? remoteControlOf(await remoteClientOf(context))
    : startedApp(context, duty);
}
