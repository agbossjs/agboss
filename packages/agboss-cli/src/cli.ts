import { StreamEventKind } from "@agboss/core";
import { type ExecutionStreamEvent } from "@agboss/core/internal";
import { styleText } from "node:util";
import { type CommandContext, type CommandHandler } from "./cli/context.js";
import { KeptText } from "./cli/kept-text.js";
import { dryRunOptionsOf } from "./cli/run-dry-run.js";
import { runContextOf } from "./cli/run-context.js";
import { builtForPlan } from "./cli/run-built.js";
import { runPlanOf, runPlanned } from "./cli/run-execute.js";
import { assertEnqueueStarts, ENQUEUE_ROLE, enqueueStart, isEnqueue } from "./cli/run-enqueue.js";
import { pauseResumeCallOf } from "./cli/run-pause.js";

/** The reply streams to stdout (stderr under --json); tool use and the summary go to stderr. */
function streamTo(context: CommandContext, kept: KeptText): (event: ExecutionStreamEvent) => void {
  const reply = context.json ? context.io.stderr : context.io.stdout;
  return (event) => {
    kept.hear(event);
    switch (event.kind) {
      case StreamEventKind.TextDelta:
        reply.write(event.delta);
        break;
      case StreamEventKind.Discarded:
        // a terminal cannot unwrite: say what is no longer the answer, then go on from a new line
        context.warn(styleText("dim", `\n[Retracted: ${event.reason}]`));
        break;
      case StreamEventKind.ToolCall:
        context.warn(styleText("dim", `\n[Agent is using tool: ${event.tool}]`));
        break;
    }
  };
}

/**
 * `agboss run` (#268 AC3, #998 PR 2 AC2): starts an execution of `--start` or resumes a pending
 * pause with `--pause <pauseId> (--decision <json> | --reply <text>)`; with `--enqueue` (#1614) the start is queued for
 * a worker and the command answers at once with its ids.
 */
export const handle: CommandHandler = async (context) => {
  const dryRun = dryRunOptionsOf(context);
  const runCtx = runContextOf(context);
  assertEnqueueStarts(context);
  const plan = await runPlanOf(context, pauseResumeCallOf(context, runCtx));
  const enqueues = isEnqueue(context);
  const { built, verifyState, releaseState } = await builtForPlan(
    context,
    plan,
    enqueues ? ENQUEUE_ROLE : undefined,
  );
  const { app } = built;
  try {
    if (enqueues && plan.kind === "start") {
      const queued = await enqueueStart(context, app, plan.start, plan.input, runCtx);
      verifyState();
      return { result: queued, warnings: app.warnings };
    }
    const kept = new KeptText();
    const result = await runPlanned(
      context,
      built,
      plan,
      runCtx,
      kept,
      streamTo(context, kept),
      dryRun,
    );
    verifyState();
    return { result, warnings: app.warnings };
  } finally {
    await app.close();
    releaseState();
  }
};
