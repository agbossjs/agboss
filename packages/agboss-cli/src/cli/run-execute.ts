import {
  ExecutionStatus,
  type AnyTenantApp,
  type DryRunOptions,
  type ExecutionOutput,
} from "@agboss/core";
import {
  builtApplicationOf,
  executeWithoutInputCheck,
  executionFieldsOf,
  tenantFieldsOf,
  type ApplicationStart,
  type AssembledApplication,
  type ExecutionStreamEvent,
} from "@agboss/core/internal";
import { createInterface } from "node:readline";
import { askWith } from "./ask.js";
import { untilDone } from "./approve.js";
import { loadChosenStart, loadCliApplication } from "./cli-application.js";
import { cliStateOf } from "./cli-sqlite.js";
import { textOption, type CommandContext } from "./context.js";
import type { KeptText } from "./kept-text.js";
import { mapRunError, runFailed, type RunExecutionContextOptions } from "./run-context.js";
import { withSimulation } from "./run-dry-run.js";
import { runInputOf } from "./run-input.js";
import { cliPendingPausesOf, type PauseResumeCall } from "./run-pause.js";
import { finishedOutputOf, pausedOutputOf, reportFinished, reportPaused } from "./run-report.js";
import { isInteractiveRun } from "./tty-guard.js";

/** Hears every stream event of the run. */
export type StreamListener = (event: ExecutionStreamEvent) => void;

/** What `agboss run` does: start an execution of a start, or resume a pause by its id. */
export type RunPlan =
  | {
      readonly kind: "start";
      readonly application: Parameters<typeof builtApplicationOf>[0];
      readonly start: ApplicationStart;
      readonly input: unknown;
    }
  | {
      readonly kind: "resume";
      readonly application: Parameters<typeof builtApplicationOf>[0];
      readonly pauseCall: PauseResumeCall;
    };

/** The plan of one `agboss run`: the chosen start with its checked input, or the pause to resume. */
export async function runPlanOf(
  context: CommandContext,
  pauseCall: PauseResumeCall | undefined,
): Promise<RunPlan> {
  if (pauseCall !== undefined) {
    return {
      kind: "resume",
      application: (await loadCliApplication(context)).application,
      pauseCall,
    };
  }
  const chosen = await loadChosenStart(context);
  return {
    kind: "start",
    application: chosen.application,
    start: chosen.start,
    input: runInputOf(context, chosen.start),
  };
}

/** The application of the plan, built on the CLI's own state file unless `--ephemeral`; `verifyState` checks it. */
export async function builtForPlan(
  context: CommandContext,
  plan: RunPlan,
): Promise<{
  readonly built: Awaited<ReturnType<typeof builtApplicationOf>>;
  readonly verifyState: () => void;
  readonly releaseState: () => void;
}> {
  const state = cliStateOf(context);
  const built = await builtApplicationOf(
    plan.application,
    { profile: textOption(context.values, "profile"), processEnv: context.io.env },
    state === undefined ? {} : { cliSqlitePath: state.path, cliSqlitePrepare: state.prepare },
  );
  const verifyState = state?.verify ?? ((): void => undefined);
  const releaseState = state?.release ?? ((): void => undefined);
  try {
    verifyState();
  } catch (error) {
    await built.app.close();
    releaseState();
    throw error;
  }
  return { built, verifyState, releaseState };
}

async function promptUntilDone(
  context: CommandContext,
  app: AnyTenantApp,
  first: ExecutionOutput,
  onStream: StreamListener,
  ownerId: string | undefined,
): Promise<ExecutionOutput> {
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    const ask = askWith(rl, (text) => context.io.stderr.write(text));
    return await untilDone(first, app, ask, undefined, onStream, ownerId);
  } finally {
    rl.close();
  }
}

export async function executeStart(
  context: CommandContext,
  app: AnyTenantApp,
  start: ApplicationStart,
  input: unknown,
  runCtx: RunExecutionContextOptions,
  onStream: StreamListener,
  dryRun?: DryRunOptions,
): Promise<ExecutionOutput> {
  const thread = textOption(context.values, "thread");
  const callOptions = {
    ...(thread === undefined ? {} : { threadId: thread }),
    ...(runCtx.ownerId === undefined ? {} : { ownerId: runCtx.ownerId }),
    ...(runCtx.tenant === undefined ? {} : { tenant: runCtx.tenant }),
    ...(runCtx.execution === undefined ? {} : { execution: runCtx.execution }),
    onStream,
    ...(dryRun === undefined ? {} : { dryRun }),
  };
  // a simulated run never prompts: its pauses are in memory, nobody could answer them after it
  if (!isInteractiveRun(context) || dryRun !== undefined) {
    return executeWithoutInputCheck(app, start.component, input, callOptions).catch(runFailed);
  }
  // listening before the first leg runs in interactive TTY mode: a line already queued on stdin is
  // kept for the approval prompt, not lost while the agent works
  const rl = createInterface({ input: process.stdin, terminal: false });
  try {
    const ask = askWith(rl, (text) => context.io.stderr.write(text));
    const first = await executeWithoutInputCheck(app, start.component, input, callOptions).catch(
      runFailed,
    );
    return await untilDone(first, app, ask, undefined, onStream, runCtx.ownerId);
  } finally {
    rl.close();
  }
}

export function validateResumeContextFlags(
  assembled: AssembledApplication,
  runCtx: RunExecutionContextOptions,
): string | undefined {
  try {
    const tenantId =
      runCtx.tenant === undefined
        ? runCtx.tenantId
        : tenantFieldsOf(assembled.tenantContext, runCtx.tenant).tenantId;
    if (runCtx.execution !== undefined) {
      executionFieldsOf(assembled.executionContext, runCtx.execution);
    }
    return tenantId;
  } catch (error) {
    throw mapRunError(error, false);
  }
}

export async function executePauseResume(
  context: CommandContext,
  app: AnyTenantApp,
  assembled: AssembledApplication,
  pauseCall: PauseResumeCall,
  runCtx: RunExecutionContextOptions,
  onStream: StreamListener,
): Promise<ExecutionOutput> {
  const tenantId = validateResumeContextFlags(assembled, runCtx);
  const resumeOptions =
    pauseCall.actor !== undefined
      ? {
          ...(tenantId === undefined ? {} : { tenantId }),
          actor: pauseCall.actor,
          onStream,
        }
      : {
          ...(tenantId === undefined ? {} : { tenantId }),
          ...(runCtx.ownerId === undefined ? {} : { ownerId: runCtx.ownerId }),
          onStream,
        };
  const first = await app.resume(pauseCall.request, resumeOptions).catch((error: unknown) => {
    throw mapRunError(error, true);
  });
  if (first.status !== ExecutionStatus.Paused || !isInteractiveRun(context)) return first;
  return promptUntilDone(context, app, first, onStream, runCtx.ownerId);
}

/** Runs the plan on the built application and reports it; the `--json` result is the second value. */
export async function runPlanned(
  context: CommandContext,
  built: Awaited<ReturnType<typeof builtApplicationOf>>,
  plan: RunPlan,
  runCtx: RunExecutionContextOptions,
  kept: KeptText,
  onStream: StreamListener,
  dryRun?: DryRunOptions,
): Promise<Record<string, unknown>> {
  const { app, assembled } = built;
  const startName = plan.kind === "start" ? { start: plan.start.name } : {};
  const result =
    plan.kind === "start"
      ? await executeStart(context, app, plan.start, plan.input, runCtx, onStream, dryRun)
      : await executePauseResume(context, app, assembled, plan.pauseCall, runCtx, onStream);
  if (result.status === ExecutionStatus.Paused) {
    const pending = await cliPendingPausesOf(app, result, runCtx.ownerId);
    reportPaused(context, app, result, pending);
    return withSimulation(context, result, pausedOutputOf(startName, result, pending));
  }
  reportFinished(context, app, result, kept);
  return withSimulation(context, result, finishedOutputOf(startName, result));
}
