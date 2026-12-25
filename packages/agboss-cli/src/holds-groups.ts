import { HoldReason, type HeldChangeOutput, type HeldExecution } from "@agboss/core";
import { commandLineOf, type CommandPart } from "./cli/command-line.js";
import type { CommandContext } from "./cli/context.js";

/**
 * `agboss holds list` groups (#1552): the held executions of a page, one group per `(reason, heldByBuildId)`, each with
 * how many, how long the oldest has been held, and what an operator does about that reason. Ids, reasons, builds and
 * timestamps only: no checkpoint value, no input, no PII.
 */

/** One `(reason, heldByBuildId)` of a page of held executions. */
export interface HeldGroup {
  readonly reason: HoldReason;
  /** The build that held them; absent when the hold names none. */
  readonly heldByBuildId?: string | undefined;
  readonly count: number;
  /** When the oldest of them was held (ISO 8601). */
  readonly oldestHeldAt: string;
  /** How long the oldest has been held at the time of the call, in milliseconds (never negative). */
  readonly oldestAgeMs: number;
  readonly recommendedAction: string;
  /** A real `agboss` command to run next: always a dry run. */
  readonly recommendedCommand: string;
}

/** What an operator does about each reason: a `Record` over every reason, so a new reason fails the typecheck here. */
const ACTION_BY_REASON: Readonly<Record<HoldReason, string>> = {
  [HoldReason.NoCompatibleBuild]:
    "deploy a build that can continue them, or roll back with `agboss snapshots activate --build <id> --dry-run`; they lift by themselves once a compatible build runs, else lift them",
  [HoldReason.RestoredValueInvalid]:
    "deploy a build with a backward-compatible DTO or a migration; they lift by themselves once a compatible build runs, else lift them",
  [HoldReason.CheckpointUnreadable]:
    "restore the PII secret that sealed the checkpoint (piiSecret / previousPiiSecret), then lift them; when the log's execution.held names an outbound call that was stored unsealed, no secret helps: look up in the other system what the call did, then stop the execution (app.stop)",
  [HoldReason.RequiredInputMissing]:
    "deploy the fix of the graph that produces the missing input, then lift them",
  [HoldReason.ModelSnapshotMismatch]:
    "re-attest the build that seals the served model snapshot (`agboss build`) or roll the provider snapshot back, then lift them",
  [HoldReason.VariantUnavailable]:
    "start an instance of the build or with the profile their experiment pinned them to; they lift by themselves then, else cancel them",
  [HoldReason.EffectOutcomeUnknown]:
    "the calls and actions named below may have taken effect. A call: ask the other system, then settle it with `agboss executions settle-outbound <id>`, and the execution goes on, or ends if it was cancelled, by itself. An action (a workflow when it is not known which of its actions ran); one named with effects of its own beside another execution's did, and its undo would have undone both: look, undo by hand what is there, then lift them: nothing runs or undoes them after that, and a step held before its failure was taken runs once more, so its first effect must be undone or be safe to repeat",
  [HoldReason.AnswerNotTaken]:
    "look at the pauses they wait at (app.listPauses; the log's pause.answer-not-taken names the answer that reached no step), deploy the fix and lift them: the recorded answer is given once more, and no new one is accepted while they are held; or cancel them (`agboss holds cancel`)",
  [HoldReason.TakeoverLimit]:
    "find why their process died (out of memory, a blocked event loop) and whether the last step took effect, deploy the fix, then lift them",
  [HoldReason.TakeoverCeiling]:
    "find why the stores could not be reached (the log's store errors) and whether their last step brings them down or took effect, then lift them",
  [HoldReason.Unrecognised]:
    "a newer build held them for a reason this one does not know (its word is on each line): act on them with that build's agboss, or lift them once you know that the cause is gone: this build cannot check that, and they go on from their checkpoints as after any lift",
};

const ORDER: readonly HoldReason[] = Object.values(HoldReason);

/** The lift dry run for one group: its reason, its build when it names one, and the tenant selection of the list. */
function commandOf(
  reason: HoldReason,
  heldByBuildId: string | undefined,
  tenantSelection: readonly CommandPart[],
): string {
  return commandLineOf("holds lift", [
    ["reason", reason],
    ["build", heldByBuildId],
    ...tenantSelection,
    ["dry-run", true],
  ]);
}

/**
 * The groups of `items`, ordered by reason (the order of `HoldReason`), then by build (no build last).
 * `tenantSelection` is repeated in each command (`--tenant acme`, `--all-tenants`, or none).
 */
export function groupHeld(
  items: readonly HeldExecution[],
  now: Date,
  tenantSelection: readonly CommandPart[] = [],
): readonly HeldGroup[] {
  const groups = new Map<
    string,
    { reason: HoldReason; build?: string; count: number; oldest: Date }
  >();
  for (const held of items) {
    const key = `${held.reason}\u0000${held.heldByBuildId ?? ""}\u0000${held.heldByBuildId === undefined ? "n" : "b"}`;
    const group = groups.get(key);
    if (group === undefined)
      groups.set(key, {
        reason: held.reason,
        ...(held.heldByBuildId === undefined ? {} : { build: held.heldByBuildId }),
        count: 1,
        oldest: held.heldAt,
      });
    else {
      group.count += 1;
      if (held.heldAt.getTime() < group.oldest.getTime()) group.oldest = held.heldAt;
    }
  }
  return [...groups.values()]
    .sort(
      (a, b) =>
        ORDER.indexOf(a.reason) - ORDER.indexOf(b.reason) ||
        Number(a.build === undefined) - Number(b.build === undefined) ||
        (a.build ?? "").localeCompare(b.build ?? ""),
    )
    .map((group) => ({
      reason: group.reason,
      heldByBuildId: group.build,
      count: group.count,
      oldestHeldAt: group.oldest.toISOString(),
      oldestAgeMs: Math.max(0, now.getTime() - group.oldest.getTime()),
      recommendedAction: ACTION_BY_REASON[group.reason],
      recommendedCommand: commandOf(group.reason, group.build, tenantSelection),
    }));
}

/** A duration as the largest whole unit (`3d`, `5h`, `12m`, `40s`): short enough for a header line. */
export function ageText(milliseconds: number): string {
  const seconds = Math.floor(milliseconds / 1000);
  if (seconds >= 86_400) return `${String(Math.floor(seconds / 86_400))}d`;
  if (seconds >= 3600) return `${String(Math.floor(seconds / 3600))}h`;
  if (seconds >= 60) return `${String(Math.floor(seconds / 60))}m`;
  return `${String(seconds)}s`;
}

/** The text lines of one group: header, recommendation, command. */
export function groupLines(group: HeldGroup): readonly string[] {
  return [
    `${group.reason}  build ${group.heldByBuildId ?? "unknown build"}  ${String(group.count)} held  oldest ${ageText(group.oldestAgeMs)} (since ${group.oldestHeldAt})`,
    `  recommended: ${group.recommendedAction}`,
    `  run: ${group.recommendedCommand}`,
  ];
}

/** One held execution as a line of `holds list`. */
export const heldLine = (held: HeldExecution): string =>
  `${held.executionId}  ${held.threadId ?? "(no record)"}  ${held.reason}${held.recordedReason === undefined ? "" : ` (${held.recordedReason})`}${held.detail === undefined ? "" : `: ${held.detail}`}  build ${held.heldByBuildId ?? "-"}  held ${held.heldAt.toISOString()}${held.liftAt === undefined ? "" : `  lifting since ${held.liftAt.toISOString()}`}${effectsText(held)}`;

type LeftEffect = NonNullable<HeldExecution["unknownEffects"]>[number];

const placeOf = ({ name, executionId, callId, needsUndoByHand, timesAsked }: LeftEffect): string =>
  [
    name,
    ...(callId === undefined ? [] : [`(call ${callId})`]),
    ...(executionId === undefined ? [] : [`of ${executionId}`]),
    ...(needsUndoByHand === true ? ["(carried out: undo it by hand)"] : []),
    ...(timesAsked === undefined ? [] : [`(asked again: ${String(timesAsked)})`]),
  ].join(" ");

/** Who relies on a step's effects, executions and visits of its own one: to be asked before a person undoes one. */
const reliedOnParts = ({ mixed }: LeftEffect): readonly string[] =>
  (mixed?.reliedOn ?? []).map(
    ({ name, executionIds, unlisted = 0, visits = [], unlistedVisits = 0 }) => {
      const by = [
        ...executionIds,
        ...(unlisted === 0 ? [] : [`up to ${String(unlisted)} more executions`]),
        ...visits.map(({ nodeId, visitNumber, itemIndex }) => {
          const item = itemIndex === undefined ? "" : `, item ${String(itemIndex)}`;
          return `${nodeId} (visit ${String(visitNumber)}${item})`;
        }),
        ...(unlistedVisits === 0 ? [] : [`up to ${String(unlistedVisits)} more visits`]),
      ];
      return `${name} relied on by ${by.join(", ")}`;
    },
  );

/** The effects its undo action would undo for somebody else. */
const theirsOf = ({ mixed }: LeftEffect): readonly string[] => [
  ...(mixed?.others ?? []).map(
    ({ name, executionId = "an execution not known" }) => `${name} by ${executionId}`,
  ),
  ...(mixed?.otherSteps ?? []).map(({ name, undo, step }) => {
    if (step === undefined) return `${name}, undone for another step`;
    return undo === undefined ? `${name} of ${step}` : `${name} of ${step}, undone by its ${undo}`;
  }),
];

const partOf = (what: string, names: readonly string[] = []): readonly string[] =>
  names.length === 0 ? [] : [`${what}: ${names.join(", ")}`];

/** A step that was not undone (#1621): which effects to undo by hand, and which to leave alone. */
const mixedLine = (effect: LeftEffect): string => {
  const { mixed } = effect;
  const own = mixed?.own ?? [];
  const parts = [
    `own: ${own.length === 0 ? "none known" : own.join(", ")}`,
    ...partOf("not its own", theirsOf(effect)),
    ...reliedOnParts(effect),
    ...partOf("record expired", mixed?.expired),
    ...partOf("still pending", mixed?.pending),
  ];
  return `${placeOf(effect)} (${parts.join("; ")})`;
};

/** The calls and actions left to a person, for the reason that names them: of unknown outcome, or not undone. */
const effectsText = ({ unknownEffects = [], onLift }: HeldExecution): string => {
  const lost = unknownEffects.filter(({ mixed }) => mixed === undefined).map(placeOf);
  const mixed = unknownEffects.filter((effect) => effect.mixed !== undefined).map(mixedLine);
  const lift =
    unknownEffects.length === 0 || onLift === undefined
      ? ""
      : `  once settled or lifted: ${onLift}`;
  return [
    lost.length === 0 ? "" : `  outcome unknown: ${lost.join(", ")}`,
    mixed.length === 0 ? "" : `  not undone: ${mixed.join(", ")}`,
    lift,
  ].join("");
};

/** What a bulk change did, as lines. */
export const changeLines = (
  context: CommandContext,
  verb: string,
  output: HeldChangeOutput,
): void => {
  context.say(
    `${output.dryRun ? "would " : ""}${verb}: ${String(output.changed)} of ${String(output.matched)} held${output.hasMore ? " (more match: call again)" : ""}`,
  );
  for (const item of output.items)
    context.say(
      `  ${item.executionId}  ${item.threadId ?? "-"}  ${item.outcome}${item.code === undefined ? "" : `  ${item.code}`}`,
    );
};
