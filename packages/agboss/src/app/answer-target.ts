import type { ChannelVerifies } from "../channels/channel-handler.js";
import type { PermitAnswer } from "../channels/pause-contexts.js";
import type { PauseChannel, PauseTarget } from "../flow/runtime/pause-channel.js";
import { PauseError } from "../core/error-families/pause-errors.js";
import { pauseKeyOf, type PauseRecord } from "../infrastructure/pause-record.js";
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
  // Stryker disable next-line StringLiteral: equivalent: channel names are non-empty key texts, so neither "" nor Stryker's sentinel is registered
  const channel = channels.get(pause.channel ?? "");
  if (channel === undefined)
    throw new OtherBuildError(`channel ${pause.channel ?? "(none recorded)"} is not in this build`);
  return channel;
}

/** The refusal of whatever is asked of `pause` through a channel that is no longer in the build: who may answer is unknown. */
export const goneChannel = (channel: string, pause: string): PauseError.PermissionDenied => {
  const why = `channel ${channel} is not in this build`;
  return new PauseError.PermissionDenied({
    message: `${pause} was asked through another channel: ${why} (renamed, removed, or another build's); the pause stays open`,
    cause: new OtherBuildError(why),
  });
};

/**
 * The refusal of an answer that a listener of `asked` got for a pause of one of the application's `workflows` whose own channel
 * is in none of them; `undefined` where one of them has it (the pause is that channel's), and where the pause's workflow is in none:
 * it is another application's on the same store, whose own listener answers for it. The log names both channels, never the pause's id.
 */
export function goneChannelIn(
  workflows: readonly AppDeps[],
  pause: PauseRecord,
  asked: string,
): PauseError.PermissionDenied | undefined {
  const isIn = (deps: AppDeps): boolean => {
    try {
      channelOfPause(deps, pause);
      return true;
    } catch {
      return false;
    }
  };
  const own = workflows.filter((deps) => graphDepsNamed(deps, pause.workflow) !== undefined);
  if (pause.channel === undefined || own.length === 0 || own.some(isIn)) return undefined;
  const { rootExecutionId, tenantId, target, channel } = pause;
  const text = `the listener of channel ${asked} got an answer to a pause of execution ${rootExecutionId} that was asked through channel ${channel} (target ${target}), which is not in this build; the pause stays open — keep the old name until its pauses are answered, use the build that has it, or reassign it to a channel this one has with anyAssignee`;
  // Stryker disable next-line OptionalChaining: equivalent: line 75 returns early when own.length === 0, so own[0] is always defined
  own[0]?.log.warn("pause.channel-not-found", text, {
    tenantId,
    executionId: rootExecutionId,
  });
  return goneChannel(channel, `pause ${pauseKeyOf(tenantId, pause.pauseId)}`);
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
