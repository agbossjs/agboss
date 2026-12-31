import type { ReflectionSummary } from "@agboss/core";
import {
  flagOption,
  textOption,
  type CommandContext,
  type CommandHandler,
  type CommandOutcome,
} from "./cli/context.js";
import { CliError, usageError } from "./cli/errors.js";
import { maxSpendOf, maxTokensOf } from "./eval/run-options.js";
import { checkedKeyOption } from "./cli/run-context.js";
import { idArgument, tenantOf } from "./cli/operator-options.js";
import { jsonLines } from "./cli/printable.js";
import { SAMPLE_KINDS } from "./cli/reflect-commands.js";
import { sinceTimeOf } from "./cli/time-options.js";
import { limitOf } from "./executions-shared.js";
import { openOperatorSurface } from "./operator/open-surface.js";
import type { OperatorSurface } from "./operator/operator-surface.js";
import { operatorErrorOf } from "./operator/refusals.js";

/**
 * `agboss reflect summary | hotspots | anomalies | sample | score` (#1664): the reads of `app.reflection` through the operator surface.
 * They write nothing, so the instance registers no build; no model is called. `agboss reflect score` is the one that spends: it has the
 * application's certified judges score kept runs, and is refused without --max-spend before the application starts; only a remote host may have a limit of its own.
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

/** `--sample <0..1>`: above 0, as a sample of nothing scores nothing. */
function sampleRateOf(context: CommandContext, command: string): number | undefined {
  const given = textOption(context.values, "sample");
  if (given === undefined) return undefined;
  const rate = Number(given);
  if (rate > 0 && rate <= 1) return rate;
  throw usageError(
    command,
    "usage.option-value",
    `option --sample needs a number above 0 and up to 1, got "${given}"`,
  );
}

/** `--idempotency-key <key>`: a key's text. */
function requestKeyOf(context: CommandContext, command: string): string | undefined {
  const given = textOption(context.values, "idempotency-key");
  return given === undefined ? undefined : checkedKeyOption(command, "idempotency-key", given);
}

/** What `score` asks for: a workflow and what it may spend, or a usage error; a remote host may have a limit of its own to give. */
function scoringOf(context: CommandContext, command: string) {
  const workflow = textOption(context.values, "workflow");
  const maxSpendUsd = maxSpendOf(context);
  const maxTokens = maxTokensOf(context);
  if (workflow === undefined)
    throw usageError(command, "usage.missing-argument", "option --workflow <name> is required");
  if (maxSpendUsd === undefined && textOption(context.values, "remote") === undefined)
    throw usageError(
      command,
      "usage.missing-argument",
      "judges cost money: option --max-spend <usd> is required",
    );
  if (maxSpendUsd === 0 || maxTokens === 0)
    throw usageError(command, "usage.option-value", "a limit of 0 scores nothing");
  return {
    tenantId: tenantIdOf(context, command),
    // left out it is the application's own default, so that a request sent again under its key is the same request
    sinceMs:
      textOption(context.values, "since") === undefined ? undefined : sinceMsOf(context, command),
    ...{ workflow, maxSpendUsd, maxTokens, sampleRate: sampleRateOf(context, command) },
    idempotencyKey: requestKeyOf(context, command),
  };
}

/** What the judges of the workflow's kept runs cost, never added to its own spend; nothing when none was asked. */
function judgesLineOf(totals: ReflectionSummary["totals"]): string | undefined {
  const { judgeCalls, estimatedJudgeCalls } = totals;
  if (judgeCalls + estimatedJudgeCalls === 0) return undefined;
  const known = `  its judges, apart from that: ${String(judgeCalls)} calls, ${usdOf(totals.judgeSpendMicros)}`;
  return estimatedJudgeCalls === 0
    ? known
    : `${known}; ${String(estimatedJudgeCalls)} of unknown cost, estimated ${usdOf(totals.estimatedJudgeSpendMicros)}`;
}

/** What a verb comes to once its flags are checked. */
type Run = (surface: OperatorSurface) => Promise<CommandOutcome>;

const VERBS: Readonly<Record<string, (context: CommandContext) => Run>> = {
  summary: (context) => {
    const request = windowOf(context, `${COMMAND} summary`);
    return async (surface) => {
      const result = await surface.reflection.summarize(request);
      if (result.workflows.length === 0) context.say("no run ended in the window");
      for (const { workflow, totals, durationMs } of result.workflows) {
        context.say(
          `${workflow}: ${String(totals.totalRuns)} runs, ${String(totals.failedRuns)} failed, ${usdOf(totals.totalSpendMicros)}, p95 ${String(durationMs.p95)} ms`,
        );
        const judges = judgesLineOf(totals);
        if (judges !== undefined) context.say(judges);
      }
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
      for (const one of result) {
        const stamp = new Date(one.recordedAt).toISOString();
        context.say(
          `${stamp}  ${one.bucketKind}  ${one.workflow}  ${one.primaryNode ?? "-"}  ${one.errorCode ?? "-"}  ${one.executionId}`,
        );
      }
      return { result };
    };
  },
  sample: (context) => {
    const command = `${COMMAND} sample`;
    const executionId = idArgument(context, command, "executionId");
    const showText = flagOption(context.values, "show-text");
    const request = {
      tenantId: tenantIdOf(context, command),
      executionId,
      ...(showText && { showText }),
    };
    return async (surface) => {
      const result = await surface.reflection.getSample(request);
      if (result === undefined)
        throw new CliError(
          "language",
          "records.not-found",
          `no sample of this execution is kept in this tenant (${executionId}): it went well, newer samples took its place, or it expired`,
          { hint: "agboss reflect anomalies shows the kept samples" },
        );
      for (const line of jsonLines(result)) context.say(line);
      return { result };
    };
  },
  score: (context) => {
    const request = scoringOf(context, `${COMMAND} score`);
    return async (surface) => {
      const result = await surface.reflection.scoreSample(request);
      const { passed, failed, noVerdict, alreadyClaimed, discarded, stoppedBy } = result;
      context.say(
        `${String(passed)} passed, ${String(failed)} failed, ${String(noVerdict)} without a verdict, ${String(alreadyClaimed)} scored before, ${String(discarded)} discarded; $${result.spentUsd.toFixed(4)}, ${String(result.spentTokens)} tokens`,
      );
      if (stoppedBy !== undefined) context.say(`stopped by: ${stoppedBy}`);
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
      'expected "agboss reflect <summary|hotspots|anomalies|sample|score>"',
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
