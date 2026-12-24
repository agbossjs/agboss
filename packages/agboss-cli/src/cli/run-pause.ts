import { assignmentShown } from "./assignment.js";
import {
  PauseRespondent,
  PauseStatus,
  type AnyTenantApp,
  type ExecutionOutput,
  type ListedPause,
  type PauseActor,
  type PauseAssignment,
  type PendingPause,
  type ResumeRequest,
} from "@agboss/core";
import { blank, commandLineOf, type CommandPart } from "./command-line.js";
import { textOption, type CommandContext } from "./context.js";
import { usageError } from "./errors.js";
import { isRemote, placePartsOf } from "../operator/remote-options.js";
import {
  answerOf,
  assertNoPauseOnlyFlags,
  assertNoStartFlagsWithPause,
} from "./run-pause-flags.js";
import {
  actorFromOption,
  checkedKeyOption,
  type RunExecutionContextOptions,
} from "./run-context.js";

/**
 * #998 PR 2 AC2, Decision 112: structured headless `paused` output (including local channel pause
 * IDs in the local CLI layer while preserving library/HTTP channel-pause ID secrecy) and direct
 * resumption via `agboss run --pause <pauseId> (--decision <json> | --reply <text>)`.
 */

export interface PauseResumeCall {
  readonly request: ResumeRequest;
  readonly actor?: PauseActor;
}

/** One pending pause as `agboss run` reports it in non-interactive / `--json` mode. */
export interface CliPausedItem extends PauseAssignment {
  readonly pauseId: string;
  readonly pauseKey?: string;
  readonly kind: string;
  readonly respondent: PauseRespondent;
  readonly step: string;
  readonly target: string;
  readonly channel?: string;
  readonly childExecutionId?: string;
  readonly itemIndex?: number;
  readonly input: unknown;
  readonly toolCall?: unknown;
  readonly externalRef?: string;
  readonly expiresAt?: string;
  readonly resumeCommand: string;
}

/** Reads `--pause`, `--decision`, `--reply` and `--answered-by`; `undefined` for a normal start run. */
export function pauseResumeCallOf(
  context: CommandContext,
  runCtx: RunExecutionContextOptions,
): PauseResumeCall | undefined {
  const rawPauseId = textOption(context.values, "pause");
  if (rawPauseId === undefined) {
    assertNoPauseOnlyFlags(context);
    return undefined;
  }
  const pauseId = checkedKeyOption("run", "pause", rawPauseId);
  assertNoStartFlagsWithPause(context);
  const actor = actorFromOption("run", textOption(context.values, "answered-by"));
  if (actor !== undefined && runCtx.ownerId !== undefined) {
    throw usageError(
      "run",
      "usage.option-value",
      "pass --answered-by <actor> (for a channel pause) or --owner <ownerId> (for an owner pause), not both",
    );
  }
  const answer = answerOf(
    textOption(context.values, "decision"),
    textOption(context.values, "reply"),
  );
  return { request: { pauseId, ...answer }, ...(actor === undefined ? {} : { actor }) };
}

/** The command that answers the next pause and where it acts: left out, the answer would go to another application. */
export interface ResumeWay {
  readonly command: "run" | "pauses answer";
  readonly place: readonly CommandPart[];
}

const RUN_HERE: ResumeWay = { command: "run", place: [] };

/** How a pause of this call is answered: by `agboss run`, or by `agboss pauses answer` on a remote, where `run` does not go. */
export function resumeWayOf(context: CommandContext): ResumeWay {
  if (isRemote(context)) return { command: "pauses answer", place: placePartsOf(context) };
  const place = ["profile", "application"] as const;
  return { command: "run", place: place.map((name) => [name, textOption(context.values, name)]) };
}

/** Builds a ready-to-run `agboss run --pause …` (or `agboss pauses answer …`) template for an agent or script. */
export function resumeCommandFor(
  pauseId: string,
  respondent: PauseRespondent,
  tenantId: string,
  ownerId: string | undefined,
  way: ResumeWay = RUN_HERE,
): string {
  return commandLineOf(way.command, [
    way.command === "run" ? ["pause", pauseId] : pauseId,
    ["decision", "<json>"],
    ["tenant", tenantId === "default" ? undefined : tenantId],
    respondent === PauseRespondent.Delegate
      ? ["answered-by", blank("<actor>")]
      : ["owner", ownerId],
    ...way.place,
    ["json", true],
  ]);
}

function itemFromListed(
  pause: ListedPause,
  ownerId: string | undefined,
  way: ResumeWay | undefined,
): CliPausedItem {
  const pauseId = pause.pauseId ?? "";
  return {
    pauseId,
    pauseKey: pause.pauseKey,
    kind: pause.kind,
    respondent: pause.respondent,
    step: pause.step,
    target: pause.target,
    ...(pause.channel === undefined ? {} : { channel: pause.channel }),
    ...(pause.childExecutionId === undefined ? {} : { childExecutionId: pause.childExecutionId }),
    ...(pause.itemIndex === undefined ? {} : { itemIndex: pause.itemIndex }),
    input: pause.input,
    ...(pause.toolCall === undefined ? {} : { toolCall: pause.toolCall }),
    ...assignmentShown(pause),
    ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
    ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt.toISOString() }),
    resumeCommand: resumeCommandFor(pauseId, pause.respondent, pause.tenantId, ownerId, way),
  };
}

function itemFromPending(
  pause: PendingPause,
  tenantId: string,
  ownerId: string | undefined,
  way: ResumeWay | undefined,
): CliPausedItem {
  const pauseId = pause.pauseId ?? "";
  const { toolCall } = pause as { readonly toolCall?: unknown };
  return {
    pauseId,
    kind: pause.kind,
    respondent: pause.respondent,
    step: pause.step,
    target: pause.target,
    ...(pause.channel === undefined ? {} : { channel: pause.channel }),
    ...(pause.childExecutionId === undefined ? {} : { childExecutionId: pause.childExecutionId }),
    ...(pause.itemIndex === undefined ? {} : { itemIndex: pause.itemIndex }),
    input: pause.input,
    ...(toolCall === undefined ? {} : { toolCall }),
    ...assignmentShown(pause),
    ...(pause.externalRef === undefined ? {} : { externalRef: pause.externalRef }),
    ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt.toISOString() }),
    resumeCommand: resumeCommandFor(pauseId, pause.respondent, tenantId, ownerId, way),
  };
}

/**
 * Lists every open pause of `result.executionId` with `includePauseIds: true` so local CLI runs
 * report `pauseId` for `PauseRespondent.Delegate` channel pauses too.
 */
export async function cliPendingPausesOf(
  app: Pick<AnyTenantApp, "listPauses">,
  result: ExecutionOutput,
  ownerId: string | undefined,
  way?: ResumeWay,
): Promise<readonly CliPausedItem[]> {
  const found: ListedPause[] = [];
  let cursor: string | undefined;
  for (;;) {
    const page = await app.listPauses({
      tenantId: result.tenantId,
      status: PauseStatus.Pending,
      includePauseIds: true,
      limit: 1000,
      ...(cursor === undefined ? {} : { cursor }),
    });
    for (const item of page.items) {
      if (item.rootExecutionId === result.executionId) found.push(item);
    }
    if (page.nextCursor === undefined) break;
    cursor = page.nextCursor;
  }
  if (found.length > 0) return found.map((pause) => itemFromListed(pause, ownerId, way));
  return result.pending.map((pause) => itemFromPending(pause, result.tenantId, ownerId, way));
}
