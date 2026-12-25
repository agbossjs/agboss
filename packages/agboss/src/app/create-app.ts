import { tenantMovesOf } from "./tenant-moves.js";
import { interruptControlsOf } from "./interrupt-controls.js";
import { cancelPartsOf } from "./cancel-parts.js";
import { runIdOf, treeControlOf, type TreeControl } from "./tree-control.js";
import { containerInlineFilesOf } from "../files/inline-offload.js";
import { knownThreadOf } from "./known-thread.js";
import { forkRunOf } from "../run/fork-run.js";
import { newThreadOf } from "./new-thread.js";
import { threadBoundTo } from "./bound-thread.js";
import { rememberedWorkflowOf } from "./app-workflow.js";
import { checkThreadOwner, isNewThread, type ThreadAccess } from "../run/thread.js";
import { parkInitialRun } from "../run/append-on-thread.js";
import { currentDryRunScope } from "./dry-run-scope.js";
import { WorkflowLife } from "./workflow-life.js";
import { runOpenedAgent } from "../run/run-agent.js";
import { openExecutionBudgets } from "../run/run-budgets.js";
import { currentVersionsOf } from "./current-versions.js";
import type { AssembledWorkflow } from "../workflow.js";
import { createWorkflowDeps } from "./app-deps.js";
import type { AppDeps, BuildOptions, WorkflowDepsParts } from "./app-deps.js";
import { rebuiltRunOf } from "./rebuilt-run.js";
import { pausedRunBook } from "./paused-runs.js";
import { knows } from "./parts.js";
import { runOptionsOf, type LiveRuns } from "./live-runs.js";
import { executionLeasesOf } from "./execution-leases.js";
import { rootLossOf } from "./root-loss-take.js";
import { markedRowsOf } from "./waiting-mark.js";
import { takeoverNotesIn } from "./takeover-reading.js";
import { businessClockOf, leasingOf } from "../infrastructure/contracts.js";
import { gatedMovesOf } from "./gated-moves.js";
import { contextValuesOf, contextsOutsideExecution } from "../flow/context/runtime-contexts.js";
import { admitRequest, executionEventAt, type ExecutionRequest } from "./run-events.js";
import { checkedStart, textStartOf } from "./starts.js";
import type { ExecutionOptions, ExecutionOutput } from "./types.js";
import type { WorkflowApp } from "./workflow-app.js";
import { ExecutionOperation } from "../core/observability.js";
import { ApplicationStoppingError } from "../core/errors.js";
import { orphanEndsOf, type OrphanEnds } from "./orphan-tree.js";
import { treeAnswersOf } from "./child-deps.js";
import { rootMovesOf, type RootMoves } from "./root-moves.js";
import { intakeCallsOf, scheduledCallOf } from "./intake-calls.js";
import type { ScheduleStarts } from "./scheduled-root.js";
import { answerPartsOf } from "./answer-parts.js";
import { answerFitOf } from "./answer-fit.js";
import { rootAdmissionOf } from "./root-admission.js";
import { setPauseTimeoutOf } from "./pause-timeout.js";
import { reassignPauseOf, replacementSendsOf } from "./pause-reassignment.js";
import { timerLooksOf, type TimerLooks } from "./workflow-poll.js";
import { meshContextValuesOf } from "../mesh/mesh-context-values.js";
import { checkedCallerId } from "../flow/context/context-values.js";

/** Why an execution or a resume is refused once `app.close()` has begun. */
const STOPPING = "the app is stopping: app.close() was called, no new execution is accepted";

/** `interruption` is aborted by `interrupt`. */
type RunsOfApp = Pick<LiveRuns, "settled" | "interrupt" | "interruption">;

/**
 * One workflow of an application instance, built, with the parts it was built from (the testing
 * toolkit's slices read them): `refuse(deadline)` stops it taking new executions — its leases then
 * wait for their trees' running step bodies until `deadline` (#367) —, `settled()` waits for
 * the running ones, `interrupt(reason)` stops what still runs (the application's graceful stop),
 * `recover` continues one of its interrupted roots (the recovery sweep, #265 S30).
 */
export interface BuiltApp extends TreeControl, OrphanEnds, TimerLooks, RootMoves, RunsOfApp {
  readonly app: WorkflowApp;
  readonly deps: AppDeps;
  readonly bundle: AssembledWorkflow;
  readonly refuse: (deadline: AbortSignal) => void;
  /** This workflow over other deps (#1621, a fork's overrides), in the same instance: its stop ends their runs too. */
  readonly over: (bundle: AssembledWorkflow, deps: AppDeps) => BuiltApp;
  /** Starts its roots for the schedules (#1615); loaded with the first one. */
  readonly scheduled: () => Promise<ScheduleStarts>;
}

/** One workflow of an application over already assembled parts (a profile applied). */
export async function buildApp(
  bundle: AssembledWorkflow,
  options: BuildOptions,
  /** `isWaitMarked` (#1616): the claims count a tenant's runs, so a queued root marks its row while it only waits for its children. */
  parts: WorkflowDepsParts & { readonly isWaitMarked?: boolean },
): Promise<BuiltApp> {
  const deps = await createWorkflowDeps(bundle, options, parts);
  return builtOver(bundle, deps, parts, new WorkflowLife());
}

/** The workflow's app over its deps. */
// eslint-disable-next-line max-lines-per-function
function builtOver(
  bundle: AssembledWorkflow,
  deps: AppDeps,
  parts: WorkflowDepsParts & { readonly isWaitMarked?: boolean },
  life: WorkflowLife,
): BuiltApp {
  const current = currentVersionsOf(deps);
  const judged = { deps, current, policy: bundle.onIncompatibleResume, ownBuild: parts.ownBuild };
  const { pausedExecutions: pauses, records: log } = parts.infrastructure;
  const { executionTrees: trees, clock, auditLog } = parts.infrastructure;
  // pauses are asked, answered and expire on the business time (#884); leases and waits on the runtime's
  const business = businessClockOf(parts.infrastructure);
  // a cancel and an answer write the notices of their sent pauses (#940)
  const marks = { turns: deps.turns, log: deps.log, notices: deps.pause?.notices };
  const stores = { ...marks, pauses, answers: log };
  const paused = pausedRunBook(stores, current, business, rebuiltRunOf(deps));
  const { live } = life;
  const leasing = leasingOf(parts.infrastructure);
  const leases = executionLeasesOf(leasing.repository, leasing.clock, {
    events: parts.auditLog,
    stopping: live.interruption,
    onLost: rootLossOf(deps),
    // #1616: a queued root that waits for its remote children leaves its tenant's place to them
    waitingRows: markedRowsOf(parts.isWaitMarked === true, parts.infrastructure, "rootQueue"),
    ...takeoverNotesIn(trees, parts.takeoverLimit),
  });
  const owned = (access: ThreadAccess) => checkThreadOwner(deps.turns, deps.config.name, access);
  const known = knownThreadOf(deps, parts.infrastructure.rootQueue);
  const fresh = (access: ThreadAccess) => isNewThread(deps.turns, deps.config.name, access);
  // a pause inside a child (#263) is validated against the child's tool
  const asked = treeAnswersOf(deps);
  const pins = parts.experiments;
  const { missingInputs } = asked;
  const admissionOf = rootAdmissionOf(judged);
  const answerFit = answerFitOf(deps, parts.ownBuild?.sources.onAnswerLeft);
  const gate = { ...judged, rootWorkflow: deps.config.name, missingInputs, pins };
  const answers = { pauses, paused, owned, ...asked, ...gate, ...marks };
  const replies = answerPartsOf(deps, business, log);
  const ownerOf = async (tenantId: string, threadId: string): Promise<string | undefined> =>
    (await deps.turns.threadOwner(deps.config.name, tenantId, threadId))?.owner;
  const newThread = threadBoundTo(newThreadOf(deps, owned), () => byId);
  const inline = containerInlineFilesOf(deps.container, clock, bundle.graph.type);
  const contexts = deps.contexts ?? contextsOutsideExecution(deps.config);
  const { version: startedVersion } = deps.config;
  const admit = <T>(request: ExecutionRequest, checks: () => Promise<T>) =>
    admitRequest(deps.observer, deps, request, checks);
  const cancelParts = cancelPartsOf(
    { ...{ deps, live, paused, trees, clock, business }, ...{ leases, admit, known } },
    parts,
  );
  // a caller's wait ends when the stop gives the run up (#954)
  const told = { auditLog, onPassEnded: parts.onPassEnded, pins, admissionOf, answerFit };
  const moves = live.abandonable(
    tenantMovesOf(gatedMovesOf({ ...cancelParts, ...told }, judged, admit)),
  );
  // its trees by id and the ids transports reserve (#807)
  const byId = treeControlOf(parts.infrastructure, cancelParts);
  /** From `app.close()` on (`onStop`), no new execution is accepted; running ones go on (#261). */
  const accepting = (): void => {
    // a dry run (#1620) writes nothing, so an operator's read-only instance may make one
    if (currentDryRunScope() === undefined) parts.ownBuild?.assertRegistered();
    if (life.isClosed) throw new ApplicationStoppingError({ message: STOPPING });
  };
  const resuming = { ...answers, ...replies, admit, accepting, moves, ownerOf, inline, leases };
  const resends = replacementSendsOf(resuming, { pauses, clock: business, deps });
  const cancel = cancelParts;
  const intake = { deps, bundle, contexts, parts, inline, admit, accepting, byId, cancel };
  const app: WorkflowApp = {
    name: deps.config.name,
    version: deps.config.version,
    warnings: deps.warnings,
    models: deps.models,
    textStart: textStartOf(bundle.graph),
    execute: async (start, input, ...[given]) => {
      const call: ExecutionOptions = given ?? {};
      const named = call.tenant?.tenantId;
      const requested = {
        operation: ExecutionOperation.Execute,
        threadId: call.threadId,
        // the tenant the request named (unchecked: a rejection names it only when it is a string)
        tenantId: typeof named === "string" ? named : undefined,
      };
      const checked = await admit(requested, async () => {
        accepting();
        // #589: the owner is stored with the thread — a key's text, before anything is read
        checkedCallerId("ExecutionOptions", "ownerId", call.ownerId);
        const valid = checkedStart(start, input, bundle.graph);
        inline.check(valid.input);
        // the contexts' values, checked before the first step and frozen (#261); the call chain
        // a mesh transport admitted, kept with them (#398)
        const values = meshContextValuesOf(contextValuesOf(contexts, call), call, clock.now());
        const { tenantId } = values.tenant;
        const thread = { tenantId, threadId: call.threadId ?? "", ownerId: call.ownerId };
        // a given id the tenant does not have yet is the caller's own new thread (#262 Q4)
        const isNew = call.threadId === undefined || (await fresh(thread));
        return { ...valid, contexts: values, isNew };
      });
      const { contexts: values } = checked;
      const { tenantId } = values.tenant;
      const runId = await runIdOf(call, tenantId, deps.executionIds, byId.reservedIds);
      const { ownerId, signal, threadId: asked, configurable } = call;
      const site = { executionId: runId, threadId: asked, start: checked.name, ownerId, signal };
      const fork = forkRunOf(configurable);
      const budgets = await admit({ ...requested, tenantId }, () =>
        openExecutionBudgets(deps, { ...site, contexts: values, fork }),
      );
      await fork?.confirm(runId);
      // the thread is known before the run starts, so `cancel(threadId)` reaches a new one too
      const threadId = checked.isNew
        ? await newThread({ tenantId, threadId: asked, ownerId }, runId)
        : (asked ?? "");
      await inline.offloadNew(checked.input, { tenantId, ownerId: runId });
      const origin = values.mesh?.trusted?.origin;
      const tree = { ...{ runId, threadId, tenantId, startedVersion, origin }, contexts: values };
      await deps.observer.onExecutionStart(executionEventAt(tree, deps));
      const begun = { start: checked.name, input: checked.input, threadId };
      const opts = { executionId: runId, contexts: values };
      const pass: Parameters<typeof moves.first>[2] = (m, s) =>
        runOpenedAgent(begun, m, { ...runOptionsOf(call, s), ...opts }, budgets);
      const park: NonNullable<Parameters<typeof moves.first>[4]> = (m) =>
        parkInitialRun(begun, m, { ...opts, ownerId, configurable }, budgets);
      const result = await moves.first(tree, call, pass, undefined, park);
      // the generated `WorkflowStarts` types the output; at run time it is the finish's validated DTO
      return result as ExecutionOutput<never>;
    },
    ...intakeCallsOf({ ...intake, resuming }),
    ...interruptControlsOf(cancelParts, moves, parts.ownBuild),
    setPauseTimeout: setPauseTimeoutOf({ pauses, owned, clock: business, accepting, deps, leases }),
    reassignPause: reassignPauseOf({ ...resends, owned, accepting, leases }),
    close: () => life.close(deps),
    resolve: (token) => deps.container.get(token),
    hasTool: (name) => knows(deps.tools, name),
  };
  rememberedWorkflowOf(app, deps, contexts);
  return {
    app,
    deps,
    bundle,
    ...life.stopCalls,
    over: (other, own) => builtOver(other, own, parts, life),
    ...orphanEndsOf({ deps, paused, trees, clock, leases }, log),
    ...rootMovesOf({ ...gate, answerFit, moves, cancel: cancelParts }),
    ...timerLooksOf(resends, leasing.repository),
    ...byId,
    scheduled: scheduledCallOf(intake, cancelParts),
  };
}
