import {
  ExecutionStatus,
  type ForkEffect,
  type ForkExecutionOutput,
  type ForkProvenance,
  type ForkSourceEffect,
} from "@agboss/core";
import type { CommandContext } from "../cli/context.js";
import { costSummary, costTotal } from "../cli/finops.js";
import { jsonLines } from "../cli/printable.js";
import { withSimulation } from "../cli/run-dry-run.js";

/** What `agboss executions fork` prints (#1621): names, counts and the fork's own answer, never a value of the source. */

const effectLine = ({
  step,
  component,
  kind,
  isBeforeFork,
  onLiveFork,
}: ForkSourceEffect): string =>
  `  ${step}  ${kind} ${component}${isBeforeFork ? "  (before the fork)" : ""}  ${onLiveFork === "replayed-under-same-key" ? "answered by the source's own under the same business key while it is kept, else DONE AGAIN" : "MAY BE DONE AGAIN"}`;

const NOT_UNDONE =
  "what is answered by the source's own is not undone if the fork fails: a payment is not refunded. A step that also did something of its own is not undone either: the fork is then held for a person (agboss holds list)";

/** What the source did that a live fork can reach again, one line each; what `none` says when there is nothing. */
export const effectLines = (effects: readonly ForkSourceEffect[]): readonly string[] =>
  effects.length === 0
    ? ["the source wrote nothing at the steps this fork can reach"]
    : [
        "the source did this at the steps the fork can reach:",
        ...effects.map(effectLine),
        ...(effects.some((effect) => effect.onLiveFork === "replayed-under-same-key")
          ? [NOT_UNDONE]
          : []),
      ];

/** What a live fork can write from its step on, one line each, by the id `--ack-effects` names it with. */
export const reachableLines = (effects: readonly ForkEffect[]): readonly string[] =>
  effects.length === 0
    ? ["a live fork from this step reaches no action or tool that writes"]
    : [
        "a live fork writes to real systems, under idempotency keys of its own. From this step it can reach:",
        ...effects.map(
          ({ id, kind, effect }) => `  ${id}  ${kind}, ${effect ?? "says nothing of its effect"}`,
        ),
      ];

const stepOf = ({ forkedFromStep }: ForkProvenance): string =>
  `${forkedFromStep.nodeId}:${String(forkedFromStep.visitNumber)}`;

const WITH_ITS_SOURCE =
  "the fork holds data of its source: an erasure of the source takes the fork's whole thread too, its later turns and its own forks";

/** Said on stderr before the fork's first step. */
export function sayReady(
  context: Pick<CommandContext, "warn">,
  fork: ForkProvenance,
  isLive: boolean,
): void {
  const values = fork.isSurrogated ? "surrogates stand for its masked values" : "its real values";
  context.warn(
    `fork of ${fork.sourceExecutionId} (${fork.sourceStatus}, ${fork.sourceKind}) from ${stepOf(fork)}: ${String(fork.skippedUpstreamSteps)} step(s) not run again; ${values}${isLive ? "; LIVE" : "; dry run"}`,
  );
  if (fork.hasRedactedFields)
    context.warn("some of its values are placeholders nothing could stand for: steps run on them");
  if (!isLive) return;
  for (const line of effectLines(fork.sourceEffects)) context.warn(line);
  context.warn(WITH_ITS_SOURCE);
}

/** The `--json` result and the `--report` file; the text output beside it. */
export function reported(
  context: CommandContext,
  forked: ForkExecutionOutput,
): Record<string, unknown> {
  const { executionId, threadId: thread, tenantId, status, fork } = forked;
  const answer = status === ExecutionStatus.Finished ? { output: forked.output } : {};
  context.say(`${status}: execution ${executionId} on thread ${thread}`);
  if (status === ExecutionStatus.Finished && !context.json)
    for (const line of jsonLines(forked.output)) context.say(line);
  if (fork.replay !== undefined)
    context.warn(
      `kept answers: ${String(fork.replay.hits)} given, ${String(fork.replay.misses)} call(s) had none`,
    );
  context.warn(`cost: ${costSummary(forked.spend)}`);
  const result = {
    ...{ executionId, thread, tenantId, status, ...answer, fork },
    cost: costTotal(forked.spend),
  };
  return withSimulation(context, forked, result);
}
