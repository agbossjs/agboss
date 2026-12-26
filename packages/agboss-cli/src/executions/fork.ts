import {
  ExecutionStatus,
  ForkError,
  type ExportedExecutionRecord,
  type ForkProvenance,
} from "@agboss/core";
import { textOption, type CommandContext, type CommandOutcome } from "../cli/context.js";
import { CliError, usageError } from "../cli/errors.js";
import { writeOutputFile } from "../eval/output-file.js";
import { openLocalOperatorSurface } from "../operator/local-surface.js";
import type { LocalOperatorSurface } from "../operator/operator-surface.js";
import { recordsReaderOf } from "./fork-records.js";
import { forkErrorOf } from "./fork-refusals.js";
import { effectLines, reachableLines, reported, sayReady } from "./fork-report.js";
import { FORK, forkPlanOf, type ForkPlan } from "./fork-request.js";

/**
 * `agboss executions fork <executionId> --from-step <nodeId[:visit]>` (#1621): a new execution from a step of a kept,
 * paused or exported one, with another prompt or model. A dry run on an instance that registers no build and continues
 * no execution, unless `--live-effects`; that one runs once the caller has named what it can do again (`--ack-effects`), and
 * is refused with the list until then. The source is never changed.
 */

/** Ends a fork before its first step, once it is known what it is made of. */
class OnlyLooked extends Error {
  constructor(readonly fork: ForkProvenance) {
    // Stryker disable next-line StringLiteral: internal sentinel caught by instanceof OnlyLooked; its message is never read
    super("only looked at");
  }
}

type Request = ForkPlan["request"];

/** What a fork of `request` is made of, with no step run and nothing written; a refusal of it is thrown. */
async function lookedAt(surface: LocalOperatorSurface, request: Request): Promise<ForkProvenance> {
  const onReady = (fork: ForkProvenance): never => {
    throw new OnlyLooked(fork);
  };
  try {
    return (await surface.forkExecution({ ...request, onReady })).fork;
  } catch (error) {
    if (error instanceof OnlyLooked) return error.fork;
    throw error;
  }
}

/** The refusal of a live fork whose caller has not named what it can do again: it lists that. */
async function unacknowledged(surface: LocalOperatorSurface, request: Request): Promise<Error> {
  // any other refusal of a live fork comes first: there is nothing to acknowledge in a fork that cannot be made
  await lookedAt(surface, request).catch((error: unknown) => {
    if (!(error instanceof ForkError.UnacknowledgedEffects)) throw error;
  });
  const plain: { -readonly [K in keyof Request]: Request[K] } = { ...request, dryRun: true };
  delete plain.acknowledgeNonIdempotentEffects;
  const { effects, sourceEffects } = await lookedAt(surface, plain);
  return usageError(
    FORK,
    "fork.unacknowledged-effects",
    [...reachableLines(effects), ...effectLines(sourceEffects), "nothing was run"]
      .map((line) => line.trim())
      .join("; "),
    {
      hint: `leave --live-effects out for a dry run, or add --ack-effects ${effects.map((one) => one.id).join(",") || "none"} once this is what is meant`,
      details: { effects, sourceEffects },
    },
  );
}

async function forked(
  context: CommandContext,
  surface: LocalOperatorSurface,
  plan: ForkPlan,
  records: readonly ExportedExecutionRecord[] | undefined,
): Promise<CommandOutcome> {
  const request = { ...plan.request, ...(records === undefined ? {} : { records }) };
  if (plan.isLive && !plan.isAcknowledged) throw await unacknowledged(surface, request);
  const result = await surface.forkExecution({
    ...request,
    onReady: (fork) => {
      sayReady(context, fork, plan.isLive);
    },
  });
  const report = reported(context, result);
  if (plan.isLive && result.status === ExecutionStatus.Paused)
    context.say("it waits for an answer: agboss pauses list shows its pauses");
  const file = textOption(context.values, "report");
  if (file === undefined) return { result: report };
  writeOutputFile(context, file, `${JSON.stringify(report, null, 2)}\n`);
  context.warn(`report: ${file}`);
  return { result: report, created: [file] };
}

export async function executionFork(context: CommandContext): Promise<CommandOutcome> {
  if (context.io.remote !== undefined)
    throw new CliError(
      "usage",
      "remote.command-unsupported",
      `agboss ${FORK} runs the project's application locally and cannot run under a remote MCP server`,
    );
  const plan = forkPlanOf(context);
  const read = recordsReaderOf(context);
  let records: readonly ExportedExecutionRecord[] | undefined;
  try {
    const { executionId, tenantId } = plan.request;
    records = await read?.({ executionId, tenantId });
  } catch (error) {
    throw forkErrorOf(error, plan.request.executionId);
  }
  const registersBuild = plan.isLive && plan.isAcknowledged;
  const surface = await openLocalOperatorSurface(context, { registersBuild });
  try {
    return await forked(context, surface, plan, records);
  } catch (error) {
    throw forkErrorOf(error, plan.request.executionId);
  } finally {
    await surface.close();
  }
}
