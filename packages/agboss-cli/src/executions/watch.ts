import { styleText } from "node:util";
import type { ExecutionTimelineEvent, SequencedExecutionEvent } from "@agboss/core";
import { openExecutionStream } from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandOutcome,
} from "../cli/context.js";
import { CliError, tenantOptionOf, usageError } from "../cli/errors.js";
import { commandLineOf } from "../cli/command-line.js";
import { jsonText, printableDeep } from "../cli/printable.js";
import { remoteClientOf } from "../operator/open-surface.js";
import { isRemote, placePartsOf } from "../operator/remote-options.js";
import { watchedOf } from "../operator/remote-records.js";

/**
 * `agboss executions watch <executionId> [--tenant <id>] [--after <seq>] [--no-follow]` (#1613): tails the execution's stream —
 * the application's `ExecutionStreamRepository`, opened without running anything — from any cursor: a running, paused or
 * ended execution, whatever instance runs it. Text mode renders the timeline for a person; `--json` writes one JSON object per
 * event per line (NDJSON) and, as the last line, the command's envelope. Ends when the execution ends (or, with
 * `--no-follow`, after what is buffered). `ExecutionError.Erased` is `execution.erased`, an unknown execution
 * `execution.unknown-execution`.
 */

/** The command, as its usage errors and its refusals name it (a function: a module-level constant is not mutated by a run that keeps the module loaded). */
const commandOf = (): string => "executions watch";

type Kind = ExecutionTimelineEvent["kind"];
type Of<K extends Kind> = Extract<ExecutionTimelineEvent, { readonly kind: K }>;

/** How the events a person reads are worded; the events not here (text, retractions) are told another way. */
const linesOf = (): { readonly [K in Kind]?: (event: Of<K>) => string } => ({
  "execution-started": (event) => `started ${event.start}`,
  "step-started": (event) =>
    `step ${event.step.component.name} (visit ${String(event.step.visitNumber)})`,
  "step-ended": (event) =>
    `step ${event.step.component.name} ended${event.decision === undefined ? "" : ` → ${event.decision}`} (${String(event.durationMs)} ms)`,
  "tool-call": (event) => `tool ${event.tool}`,
  "execution-paused": (event) => `paused (${String(event.pendingCount)} waiting)`,
  "execution-resumed": (event) => `resumed (${event.reason})`,
  "lease-takeover": (event) => `lease taken over by ${event.holderInstanceId} (${event.reason})`,
  "step-handed-over": (event) => `step handed over (${event.reason})`,
  "execution-steered": (event) => `steered (${event.outcome})`,
  "execution-ended": (event) =>
    `ended: ${event.status}${event.errorCode === undefined ? "" : ` (${event.errorCode})`}`,
});

/** One event as the lines and text a person reads; nothing for a kind a person has no use for. */
export function shownOf(event: SequencedExecutionEvent): {
  readonly text?: string;
  readonly line?: string;
} {
  const timeline = event.event;
  if (timeline.kind === "text-delta") return { text: timeline.delta };
  if (timeline.kind === "discarded") return { line: styleText("dim", "[retracted]") };
  if (timeline.kind === "cursor-expired")
    return {
      line: styleText(
        "dim",
        `[trimmed: the stream begins at ${String(timeline.firstAvailableSequence)}]`,
      ),
    };
  const word = (
    linesOf()[timeline.kind] as ((one: ExecutionTimelineEvent) => string) | undefined
  )?.(timeline);
  return word === undefined ? {} : { line: `${event.at.slice(11, 23)} ${word}` };
}

/** `--after <seq>`: a whole number from 0. */
export function afterOf(given: string | undefined): number | undefined {
  if (given === undefined) return undefined;
  if (/^\d{1,15}$/u.test(given)) return Number(given);
  throw usageError(
    commandOf(),
    "usage.option-value",
    `option --after needs a whole number from 0, got "${given}"`,
  );
}

/** The refusals of the stream a script reads by code. */
const refusalCodes = (): readonly string[] => ["execution.erased", "execution.unknown-execution"];

/** A refusal of the stream, told by its code so that a script reads it. */
export function refusedAs(error: unknown): Error {
  const code =
    typeof error === "object" && error !== null && "code" in error ? error.code : undefined;
  const refusal = refusalCodes().find((one) => one === code);
  if (refusal !== undefined)
    return new CliError("language", refusal, error instanceof Error ? error.message : refusal);
  return error instanceof Error ? error : new Error(String(error));
}

/** One event to the output: a JSON line under `--json`, else what a person reads. */
function print(context: CommandContext, event: SequencedExecutionEvent): void {
  if (context.json) {
    context.io.stdout.write(`${jsonText(event)}\n`);
    return;
  }
  // text mode: nothing a model or a tool said reaches the terminal as a control (an escape, an OSC, a bell)
  const { text, line } = shownOf(printableDeep(event));
  if (text !== undefined) context.io.stdout.write(text);
  // its own styling stays: what the event says is printable already, and never makes a line of its own
  if (line !== undefined) context.io.stdout.write(`${line.replaceAll("\n", "\\u{a}")}\n`);
}

/** What is watched: the application's stream store, or the stream of a control plane (#1626). */
type Watched = Pick<
  Awaited<ReturnType<typeof openExecutionStream>>,
  "application" | "isRecorded" | "watchExecution" | "close"
>;

/** The stream of `--remote`: it is followed until the execution ends, so `--no-follow` has nothing to ask it with. */
async function remoteStream(context: CommandContext): Promise<Watched> {
  const [, executionId] = context.positionals;
  if (flagOption(context.values, "no-follow"))
    throw usageError(
      commandOf(),
      "remote.option-unsupported",
      "--no-follow is not taken remotely: the control plane streams until the execution ends",
      {
        hint: "agboss executions get <executionId> shows the execution as it is now; without --no-follow the watch prints what is buffered first, and Ctrl+C ends it",
        nextCommand: commandLineOf("executions get", [
          ...(executionId === undefined ? [] : [executionId]),
          ["tenant", textOption(context.values, "tenant")],
          ...placePartsOf(context),
        ]),
      },
    );
  const client = await remoteClientOf(context);
  return {
    application: client.target.base,
    isRecorded: true,
    watchExecution: (executionId, options) =>
      watchedOf(client, executionId, { signal: new AbortController().signal, ...options }),
    // Stryker disable next-line ArrowFunction: equivalent: executionWatch only awaits opened.close()
    close: () => Promise.resolve(),
  };
}

async function localStream(context: CommandContext): Promise<Watched> {
  const { application } = await loadCliApplication(context);
  return openExecutionStream(application, {
    profile: textOption(context.values, "profile"),
    processEnv: context.io.env,
    command: "agboss executions watch",
  });
}

export async function executionWatch(context: CommandContext): Promise<CommandOutcome> {
  const [, executionId, ...rest] = context.positionals;
  if (executionId === undefined || rest.length > 0)
    throw usageError(
      commandOf(),
      "usage.missing-argument",
      'expected "agboss executions watch <executionId>"',
    );
  const tenantId = tenantOptionOf(commandOf(), textOption(context.values, "tenant"));
  const afterSequence = afterOf(textOption(context.values, "after"));
  const opened = await (isRemote(context) ? remoteStream(context) : localStream(context));
  const stop = new AbortController();
  const interrupt = (): void => {
    stop.abort();
  };
  process.once("SIGINT", interrupt);
  let count = 0;
  try {
    if (!opened.isRecorded)
      context.warn(
        `${opened.application} does not record execution streams: set @Application({ retention: { executionStream } })`,
      );
    for await (const event of opened.watchExecution(executionId, {
      ...(tenantId === undefined ? {} : { tenantId }),
      ...(afterSequence === undefined ? {} : { afterSequence }),
      follow: !flagOption(context.values, "no-follow"),
      signal: stop.signal,
    })) {
      count += 1;
      print(context, event);
    }
    return { result: { events: count } };
  } catch (error) {
    throw refusedAs(error);
  } finally {
    process.off("SIGINT", interrupt);
    await opened.close();
  }
}
