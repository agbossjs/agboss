import {
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { idArgument, tenantOf } from "./cli/operator-options.js";
import { SAMPLE_KINDS } from "./cli/reflect-commands.js";
import { sinceTimeOf } from "./cli/time-options.js";
import { limitOf } from "./executions-shared.js";
import { openOperatorSurface } from "./operator/open-surface.js";
import type { OperatorSurface } from "./operator/operator-surface.js";
import { operatorErrorOf } from "./operator/refusals.js";

/**
 * `agboss reflect summary | hotspots | anomalies | sample` (#1664): the reads of `app.reflection` through the operator surface.
 * They write nothing, so the instance registers no build; no model is called.
 */

const COMMAND = "reflect";

/** The tenant read: a read of the rollups is always of one. */
const tenantIdOf = (context: CommandContext, command: string): string =>
  tenantOf(context, command) ?? "default";

const sinceMsOf = (context: CommandContext, command: string): number =>
  sinceTimeOf(command, textOption(context.values, "since") ?? "7d", new Date()).getTime();

/** The runs `summary` and `hotspots` read. */
function windowOf(context: CommandContext, command: string) {
  const option = (name: string): string | undefined => textOption(context.values, name);
  return {
    tenantId: tenantIdOf(context, command),
    sinceMs: sinceMsOf(context, command),
    workflow: option("workflow"),
    buildId: option("build"),
    experimentId: option("experiment"),
  };
}

const usdOf = (micros: number): string => `$${(micros / 1_000_000).toFixed(4)}`;

/** What a verb comes to once its flags are checked. */
type Run = (surface: OperatorSurface) => Promise<CommandOutcome>;

const VERBS: Readonly<Record<string, (context: CommandContext) => Run>> = {
  summary: (context) => {
    const request = windowOf(context, `${COMMAND} summary`);
    return async (surface) => {
      const result = await surface.reflection.summarize(request);
      if (result.workflows.length === 0) context.say("no run ended in the window");
      for (const { workflow, totals, durationMs } of result.workflows)
        context.say(
          `${workflow}: ${String(totals.totalRuns)} runs, ${String(totals.failedRuns)} failed, ${usdOf(totals.totalSpendMicros)}, p95 ${String(durationMs.p95)} ms`,
        );
      return { result };
    };
  },
  hotspots: (context) => {
    const request = windowOf(context, `${COMMAND} hotspots`);
    return async (surface) => {
      const result = await surface.reflection.detectHotspots(request);
      if (result.hotspots.length === 0) context.say("no hotspot in the window");
      for (const {
        severity,
        kind,
        workflow,
        node,
        judgeFirstBlocked,
        sampleExecutionIds,
      } of result.hotspots) {
        const runs =
          sampleExecutionIds.length === 0 ? "" : `  runs ${sampleExecutionIds.join(", ")}`;
        const judge = judgeFirstBlocked ? "  (calibrate the judge first)" : "";
        context.say(
          `${severity}  ${kind}  ${workflow}${node === undefined ? "" : ` at ${node}`}${judge}${runs}`,
        );
      }
      for (const one of result.workflows)
        if (one.status === "insufficient-data")
          context.say(
            `${one.workflow}: insufficient data, ${String(one.observedRuns)} of ${String(one.requiredRuns)} runs`,
          );
      return { result };
    };
  },
  anomalies: (context) => {
    const command = `${COMMAND} anomalies`;
    const bucket = textOption(context.values, "bucket");
    const request = {
      tenantId: tenantIdOf(context, command),
      sinceMs: sinceMsOf(context, command),
      workflow: textOption(context.values, "workflow"),
      // the parser holds it to the kinds: its `choices`
      bucketKind: SAMPLE_KINDS.find((kind) => kind === bucket),
      limit: limitOf(context, command),
    };
    return async (surface) => {
      const result = await surface.reflection.listAnomalies(request);
      if (result.length === 0) context.say("no sample in the window");
      for (const one of result)
        context.say(
          [
            // a remote answer is JSON: its instants are text
            new Date(one.recordedAt).toISOString(),
            one.bucketKind,
            one.workflow,
            one.primaryNode ?? "-",
            one.errorCode ?? "-",
            one.executionId,
          ].join("  "),
        );
      return { result };
    };
  },
  sample: (context) => {
    const command = `${COMMAND} sample`;
    const executionId = idArgument(context, command, "executionId");
    const tenantId = tenantIdOf(context, command);
    return async (surface) => {
      const result = await surface.reflection.getSample({ tenantId, executionId });
      if (result === undefined)
        throw new CliError(
          "language",
          "records.not-found",
          `no sample of this execution is kept in this tenant (${executionId}): it went well, newer samples took its place, or it expired`,
          { hint: "agboss reflect anomalies shows the kept samples" },
        );
      context.say(JSON.stringify(result, undefined, 2));
      return { result };
    };
  },
};

export const handle: CommandHandler = async (context) => {
  const verb = VERBS[String(context.positionals[0])];
  if (verb === undefined)
    throw usageError(
      COMMAND,
      "usage.missing-argument",
      'expected "agboss reflect <summary|hotspots|anomalies|sample>"',
    );
  const run = verb(context);
  const surface = await openOperatorSurface(context, { registersBuild: false });
  try {
    return await run(surface);
  } catch (error) {
    throw operatorErrorOf(error);
  } finally {
    await surface.close();
  }
};
