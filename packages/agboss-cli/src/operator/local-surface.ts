import { assignmentShown } from "../cli/assignment.js";
import {
  ApplicationContext,
  PauseStatus,
  ThreadStatus,
  type AnyTenantApp,
  type CancelOptions,
  type ListedPause,
  type PauseCallerOptions,
  type PausesQuery,
  type SettleOutboundCallRequest,
  type StopOptions,
} from "@agboss/core";
import {
  builtApplicationOf,
  fenceGcBlockersOfInstance,
  keepsNoRecords,
} from "@agboss/core/internal";
import { loadCliApplication } from "../cli/cli-application.js";
import { cliStateOf } from "../cli/cli-sqlite.js";
import { textOption, type CommandContext } from "../cli/context.js";
import { CliError } from "../cli/errors.js";
import { mapRunError } from "../cli/run-context.js";
import { notKept } from "../executions-shared.js";
import type {
  LocalOperatorSurface,
  PauseDryRunResult,
  TenantScope,
  ThreadInterruptDryRunResult,
} from "./operator-surface.js";

/**
 * The operator surface on this process's own application (#1624): built as `agboss run` builds it — on
 * `.agboss/cli.sqlite` when the application keeps its stores in memory and `--ephemeral` is not given (#998), so a
 * pause made by `agboss run` is at once visible to `agboss pauses list` and `agboss threads history`. A call that
 * only reads registers no build in the store (`registersBuild: false`, #1465: an inspection never takes a rank); one
 * that changes a pause or a thread (an answer, a reassignment, a deadline, an interrupt, an unpause) is a build
 * like `agboss run`: the application refuses to write for an instance that is no build.
 */

export interface LocalSurfaceOptions {
  /** `false`: the instance saves no snapshot and takes no rank; it continues no execution either. */
  readonly registersBuild: boolean;
}

/** The statuses a thread's last transition puts in one of the two states an interrupt can reach. */
const WOULD_AFFECT: ReadonlyMap<ThreadStatus, ThreadInterruptDryRunResult["wouldAffect"]> = new Map(
  [
    [ThreadStatus.Running, "running"],
    [ThreadStatus.Pausing, "running"],
    [ThreadStatus.Paused, "paused"],
    [ThreadStatus.ExternallyPaused, "paused"],
    [ThreadStatus.DualPaused, "paused"],
  ],
);

/** The query with exactly one scope: every tenant's, or one tenant's (`"default"` when none is named). */
const scoped = <TQuery extends object>(
  query: TQuery & TenantScope,
):
  | (Omit<TQuery, keyof TenantScope> & { readonly allTenants: true })
  | (Omit<TQuery, keyof TenantScope> & { readonly tenantId: string }) => {
  const { tenantId, allTenants, ...rest } = query;
  return allTenants === true
    ? { ...rest, allTenants }
    : { ...rest, tenantId: tenantId ?? "default" };
};

/** The open pause `pauseId` names, or the conflict that says it is none (closed, expired, another tenant's). */
async function openPauseOf(
  app: AnyTenantApp,
  pauseId: string,
  tenantId: string,
): Promise<ListedPause> {
  const page = await app.listPauses({
    tenantId,
    pauseId,
    includePauseIds: true,
    status: PauseStatus.Pending,
    limit: 1,
  });
  const [pause] = page.items;
  if (pause === undefined)
    throw new CliError(
      "conflict",
      "pause.closed",
      "no open pause has this id in this tenant: it was answered, cancelled or expired, or it is another tenant's",
      {
        hint: "agboss pauses list shows the open pauses",
        nextCommand: "agboss pauses list --json",
      },
    );
  return pause;
}

const dryRunOf = (
  pause: ListedPause,
  wouldChange: Readonly<Record<string, unknown>>,
): PauseDryRunResult => ({
  dryRun: true,
  pauseKey: pause.pauseKey,
  tenantId: pause.tenantId,
  target: pause.target,
  ...(pause.channel === undefined ? {} : { channel: pause.channel }),
  ...assignmentShown(pause),
  ...(pause.expiresAt === undefined ? {} : { expiresAt: pause.expiresAt }),
  wouldChange,
});

/** What a dry run of a thread interrupt says: its status history decides, nothing is marked. */
async function dryInterrupt(
  app: AnyTenantApp,
  threadId: string,
  options: CancelOptions | StopOptions,
): Promise<ThreadInterruptDryRunResult> {
  const tenantId = options.tenantId ?? "default";
  const history = await app.getStatusHistory(threadId, { tenantId });
  const last = history.at(-1);
  return {
    dryRun: true,
    threadId,
    tenantId,
    wouldAffect: (last === undefined ? undefined : WOULD_AFFECT.get(last.toStatus)) ?? "none",
  };
}

/** Everything but the pause's id, and nothing `undefined`: what a dry run says it would change. */
const changeOf = (request: object): Readonly<Record<string, unknown>> =>
  Object.fromEntries(
    Object.entries(request).filter(([key, value]) => key !== "pauseId" && value !== undefined),
  );

/** The application, when it keeps execution records: of one that does not, "none" would read as "nothing ran" (`records.not-kept`). */
function kept(app: AnyTenantApp): AnyTenantApp {
  if (keepsNoRecords(app.resolve(ApplicationContext))) throw notKept();
  return app;
}

function surfaceOn(app: AnyTenantApp, release: () => Promise<void>): LocalOperatorSurface {
  return {
    mode: "local",
    listPauses: (query: PausesQuery & TenantScope) => app.listPauses(scoped(query)),
    answerPause: (request, caller) =>
      app.resume(request, caller).catch((error: unknown) => {
        throw mapRunError(error, true);
      }),
    reassignPause: async (request, caller: PauseCallerOptions) => {
      const { dryRun, ...asked } = request;
      if (dryRun !== true) return app.reassignPause(asked, caller);
      const pause = await openPauseOf(app, request.pauseId, caller.tenantId ?? "default");
      return dryRunOf(pause, changeOf(asked));
    },
    setPauseTimeout: async (request, caller: PauseCallerOptions) => {
      const { dryRun, ...asked } = request;
      if (dryRun !== true) return app.setPauseTimeout(asked, caller);
      const pause = await openPauseOf(app, request.pauseId, caller.tenantId ?? "default");
      return dryRunOf(pause, changeOf(asked));
    },
    cancelThread: (threadId, options) => {
      const { dryRun, ...asked } = options;
      return dryRun === true ? dryInterrupt(app, threadId, asked) : app.cancel(threadId, asked);
    },
    stopThread: (threadId, options) => {
      const { dryRun, ...asked } = options;
      return dryRun === true ? dryInterrupt(app, threadId, asked) : app.stop(threadId, asked);
    },
    pauseThread: (threadId, options) => app.pause(threadId, options),
    unpauseThread: (threadId, options) => app.unpause(threadId, options),
    getThreadHistory: (threadId, options) => app.getStatusHistory(threadId, options),
    listExecutions: async (query) => kept(app).listExecutions(scoped(query)),
    getExecution: async (executionId, options) => kept(app).getExecution(executionId, options),
    getAuditLog: (tree) => app.auditLogOf(tree),
    getOutboundCalls: (tree) => app.outboundCallsOf(tree),
    getPendingOutboundCalls: (query) => app.pendingOutboundCallsOf(query),
    forkExecution: (request) => app.fork(request),
    // the application refuses a request that names no actor
    settleOutboundCall: (request) => app.settleOutboundCall(request as SettleOutboundCallRequest),
    recordFeedback: (request) => app.recordFeedback(request),
    experiments: app.experiments,
    reflection: app.reflection,
    checkHealth: (probe) => (probe === "liveness" ? app.checkLiveness() : app.checkReadiness()),
    close: release,
  };
}

/** Opens the local surface of the application `--application` / package.json names, on the CLI's own state. */
export async function openLocalOperatorSurface(
  context: CommandContext,
  { registersBuild }: LocalSurfaceOptions,
): Promise<LocalOperatorSurface> {
  const { application } = await loadCliApplication(context);
  const state = cliStateOf(context);
  const built = await builtApplicationOf(
    application,
    { profile: textOption(context.values, "profile"), processEnv: context.io.env },
    {
      registersBuild,
      ...(state === undefined
        ? {}
        : { cliSqlitePath: state.path, cliSqlitePrepare: state.prepare }),
    },
  );
  const release = async (): Promise<void> => {
    try {
      state?.verify();
    } finally {
      await built.app.close();
      state?.release();
    }
  };
  try {
    state?.verify();
  } catch (error) {
    await built.app.close();
    state?.release();
    throw error;
  }
  return {
    ...surfaceOn(built.app, release),
    fenceGcBlockers: () => fenceGcBlockersOfInstance(built.infrastructure),
  };
}
