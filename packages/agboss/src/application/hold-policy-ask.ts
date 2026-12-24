import type { PauseAssignee } from "../channels/pause-contexts.js";
import type { Class } from "../components/injection.js";
import { HoldReason } from "../infrastructure/execution-hold.js";
import type { Milliseconds } from "../units/index.js";
import { levelOf, merged, type AskMissingInputPolicy, type HoldPolicy } from "./hold-policy.js";

/** The ask of a hold policy for a missing required input (#1571), resolved from its levels: the application's, then the workflow's. */

/** The ask for a missing required input with every default filled in: what the visit acts on. */
export interface ResolvedAskMissingInput {
  /** Whether a person is asked: enabled, and a channel to ask through. */
  readonly enabled: boolean;
  readonly channel?: Class | undefined;
  /** Absent: nobody in particular. */
  readonly assignees?: readonly PauseAssignee[] | undefined;
  /** Who may answer, decided by code; absent: the assignees. */
  readonly permitAnswer?: AskMissingInputPolicy["permitAnswer"];
  /** Who reads a reply that is neither the JSON object nor the plain value. */
  readonly channelInterpreter?: Class | undefined;
  /** How long it waits; absent: the target's own (`hours(24)`, or a profile's). */
  readonly timeout?: Milliseconds | undefined;
  /** The levels that named a `channel` beside `enabled: false` (`[ask.channel-ignored]`): off won there. */
  readonly channelIgnoredAt?: readonly AskLevel[];
}

/** A level the ask is read from, least specific first. */
export enum AskLevel {
  Application = "application",
  Workflow = "workflow",
}

/** One level's `ask` as it may have been written: absent, a flag, or the policy. */
const askOf = (policy: HoldPolicy | undefined): boolean | AskMissingInputPolicy | undefined =>
  policy?.[HoldReason.RequiredInputMissing]?.ask;

/**
 * One level's ask as it counts in the merge: `ask: false` is `{ enabled: false }`, `ask: true` `{ enabled: true }`, and a
 * level that names a `channel` and says nothing of `enabled` turns the ask on at that level (#1571, Q2).
 */
function askLevelOf(policy: HoldPolicy | undefined): Partial<AskMissingInputPolicy> | undefined {
  const level = levelOf<AskMissingInputPolicy>(askOf(policy));
  return level?.channel !== undefined && level.enabled === undefined
    ? { ...level, enabled: true }
    : level;
}

/** The fields of the ask the application's and the workflow's levels set, the most specific winning. */
export const mergedAskMissingInput = (
  application: HoldPolicy | undefined,
  workflow: HoldPolicy | undefined,
): Partial<AskMissingInputPolicy> =>
  merged<AskMissingInputPolicy>([application, workflow].map(askLevelOf));

/** The levels whose own ask names a `channel` and says `enabled: false`: off wins, the channel is ignored. */
export function askChannelIgnoredAt(
  application: HoldPolicy | undefined,
  workflow: HoldPolicy | undefined,
): readonly AskLevel[] {
  const levels = [
    [AskLevel.Application, application],
    [AskLevel.Workflow, workflow],
  ] as const;
  return levels.flatMap(([at, policy]) => {
    const level = levelOf<AskMissingInputPolicy>(askOf(policy));
    return level?.enabled === false && level.channel !== undefined ? [at] : [];
  });
}

/**
 * The ask of a workflow of the application: the defaults, under the application's, under the workflow's — field by
 * field, the most specific level that sets one winning: `ask: false` of a level turns an inherited ask off, a level that
 * names a `channel` turns it on (unless it says `enabled: false` itself).
 */
export function resolvedAskMissingInput(
  application: HoldPolicy | undefined,
  workflow: HoldPolicy | undefined,
): ResolvedAskMissingInput {
  const told = mergedAskMissingInput(application, workflow);
  const ignored = askChannelIgnoredAt(application, workflow);
  return {
    enabled: told.channel !== undefined && told.enabled === true,
    channel: told.channel,
    assignees: told.assignees,
    timeout: told.timeout,
    ...(told.permitAnswer === undefined ? {} : { permitAnswer: told.permitAnswer }),
    ...(told.channelInterpreter === undefined
      ? {}
      : { channelInterpreter: told.channelInterpreter }),
    ...(ignored.length === 0 ? {} : { channelIgnoredAt: ignored }),
  };
}
