import type { ChannelVerifies } from "../channels/channel-handler.js";
import type { PermitAnswer } from "../channels/pause-contexts.js";
import type { PauseChannel, PauseTarget } from "../flow/runtime/pause-channel.js";
import type { PauseRecord } from "../infrastructure/pause-record.js";
import { OtherBuildError } from "./answer-verdict.js";
import type { AppDeps } from "./app-deps.js";
import { graphDepsNamed } from "./own-deps.js";

/**
 * The target and the channel of a pause as this build has them, for whoever asks who may act on it (#1307c, #1520). Fail
 * closed: a workflow, a target or a channel that is not found (renamed, removed, another build of a rolling deployment)
 * throws. What it would have asked of a person is unknown, which is never the same as nothing.
 */

/** The pause's target; throws for a workflow or a target this build does not have: it is unknown whether it has a `permitAnswer`. */
export function targetOfPause(deps: AppDeps, pause: PauseRecord): PauseTarget {
  // never another workflow's target of the same name
  const targetOf = graphDepsNamed(deps, pause.workflow)?.targetOf;
  let target: PauseTarget | undefined;
  let cause: unknown;
  try {
    target = targetOf?.(pause.target);
  } catch (error) {
    cause = error;
  }
  if (target === undefined) throw new OtherBuildError(`no pause target ${pause.target}`, { cause });
  return target;
}

/** A pause's `permitAnswer` as its workflow has it now; `undefined`: its target is found and has none. */
export const permitsOf =
  (deps: AppDeps) =>
  (pause: PauseRecord): PermitAnswer | undefined =>
    targetOfPause(deps, pause).permitAnswer;

/** The channel the pause was asked through; `undefined`: its target has none (its thread's owner answers); throws when it is not found. */
export function channelOfPause(deps: AppDeps, pause: PauseRecord): PauseChannel | undefined {
  const { channels } = targetOfPause(deps, pause);
  if (pause.channel === undefined && channels.size === 0) return undefined;
  const channel = channels.get(pause.channel ?? "");
  if (channel === undefined)
    throw new OtherBuildError(`channel ${pause.channel ?? "(none recorded)"} is not in this build`);
  return channel;
}

/** What the channel of a pause verifies: `{}` only for a channel that is found and says it verifies nothing. */
export const verifiesOf =
  (deps: AppDeps) =>
  (pause: PauseRecord): ChannelVerifies => {
    try {
      return channelOfPause(deps, pause)?.sender.verifies ?? {};
    } catch (error) {
      // the person is told no more than that they may not: who runs the application reads here why (never the pause's id)
      const text = `an act on a pause of execution ${pause.rootExecutionId} was refused: its target ${pause.target} or channel ${pause.channel ?? "(none recorded)"} is not in this build; the pause stays open — use the build that has it, or reassign it with anyAssignee`;
      deps.log.warn("pause.channel-not-found", text, {
        tenantId: pause.tenantId,
        executionId: pause.rootExecutionId,
      });
      throw error;
    }
  };
