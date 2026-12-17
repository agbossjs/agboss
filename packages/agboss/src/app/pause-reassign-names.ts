import type { Class } from "../components/injection.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import type { AppDeps } from "./app-deps.js";
import { ownDepsOf } from "./own-deps.js";
import { incompatible } from "./pause-reassign-plan.js";

/**
 * The classes a request's names stand for (#1624: `agboss pauses reassign --target <name> --channel <name>`):
 * a target of the pause's workflow, a channel of any of its targets; a class is itself. A name the workflow has
 * none of is `PauseError.IncompatibleTarget` naming it (a component name is no secret), as a class it lacks is.
 */

type Named = Class | string | undefined;

/** The class of the pause target called `asked` in the pause's workflow; a class is itself. */
function targetClassOf(deps: AppDeps, pause: PauseRecord, asked: Named): Class | undefined {
  if (typeof asked !== "string") return asked;
  const found = (ownDepsOf(deps, pause.workflow).targets ?? []).find((one) => one.name === asked);
  if (found === undefined)
    throw incompatible(pause, `the target "${asked}" is not one of this workflow's targets`);
  return found.cls;
}

/** The class of the channel called `asked` among the channels of the workflow's targets; a class is itself. */
function channelClassOf(deps: AppDeps, pause: PauseRecord, asked: Named): Class | undefined {
  if (typeof asked !== "string") return asked;
  const channels = (ownDepsOf(deps, pause.workflow).targets ?? []).flatMap((one) => [
    ...one.channels.values(),
  ]);
  const found = channels.find((one) => one.name === asked);
  if (found === undefined)
    throw incompatible(pause, `the channel "${asked}" is not one of this workflow's channels`);
  return found.cls;
}

/** The request's target and channel as the classes they name. */
export function namedClassesOf(
  deps: AppDeps,
  pause: PauseRecord,
  asked: { readonly target?: Named; readonly channel?: Named },
): { readonly target: Class | undefined; readonly channel: Class | undefined } {
  return {
    target: targetClassOf(deps, pause, asked.target),
    channel: channelClassOf(deps, pause, asked.channel),
  };
}
