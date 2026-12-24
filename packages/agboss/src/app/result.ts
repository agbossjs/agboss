import { inTenant } from "../flow/context/tenant-scope.js";
import { maskedOwnRecords } from "../flow/runtime/child-own.js";
import { compensationRecordsOf } from "../flow/compensation.js";
import { withChildPauses } from "../flow/runtime/child-records.js";
import type { ExecutionRecord, PauseAnswerRecord } from "../flow/runtime/execution-record.js";
import type { AgentExecutionDeps } from "../run/types.js";
import type { AgentExecutionOutput } from "../run/types.js";
import { ExecutionStatus, type ExecutionOutput } from "./types.js";
import { AGBossError } from "../core/errors.js";
import { errorRecordOf } from "../core/error-record.js";
import type { ComponentRecord } from "../flow/runtime/records.js";
import { ownValuesHidden, shownEntriesOf, shownErrorOf } from "../pii/known-records.js";
import { NO_OBSERVABILITY_MASK } from "../pii/observability-mask.js";
import { maskedEntries, maskedTreeRecordOf, treeMasksFor, type TreeDeps } from "./record-masks.js";
import { pendingPauseOf, type PendingPause, type WaitingPause } from "../pause/index.js";
import { PauseRespondent } from "../pause/respondent.js";

/** A pause as callers see it: a `Channel` pause's id stays with its channel (#267 AC3). */
const visiblePauseOf = (pause: WaitingPause): PendingPause =>
  pendingPauseOf(pause, pause.respondent === PauseRespondent.Owner);

/**
 * The full record of an execution (`{ includeRecord: true }`, #270 AC16); its `pauses`, and its children's,
 * are read once the tree rests (`withPauseAnswers`, #267 S107 / S124 c).
 */
const recordOf = (run: AgentExecutionOutput): ExecutionRecord => ({
  path: run.path,
  scope: Object.values(run.data.scope),
  outdatedValues: run.data.outdatedValues,
  ...(run.data.lastError === null ? {} : { lastError: run.data.lastError }),
  spend: run.cost,
  children: withChildPauses(run.data.children ?? [], []),
  pauses: [],
  compensations: compensationRecordsOf(run.data.compensations),
  toolCalls: run.data.toolCalls ?? [],
  retrievals: run.data.retrievals,
  ...(run.data.actionCalls === undefined ? {} : { actionCalls: run.data.actionCalls }),
  ...(run.data.a2aCalls === undefined ? {} : { a2aCalls: run.data.a2aCalls }),
  ...(run.data.fileTranscripts === undefined ? {} : { fileTranscripts: run.data.fileTranscripts }),
  steps: run.data.steps ?? [],
  ...(run.data.origin === undefined ? {} : { origin: run.data.origin }),
});

/**
 * An execution of the core, as the app reports it — one pass's: its children's pauses are filled
 * once the tree rests (`withPauseAnswers`).
 */
export function runResultOf(
  run: AgentExecutionOutput,
  withRecord: boolean,
  finishOf: (name: string) => ComponentRecord,
): ExecutionOutput {
  const base = {
    threadId: run.threadId,
    tenantId: run.tenantId,
    executionId: run.runId,
    path: run.path,
    spend: run.cost,
    launches: run.data.launches ?? [],
    children: withChildPauses(run.data.children ?? [], []),
    handledErrors: run.data.handledErrors ?? [],
    compensations: compensationRecordsOf(run.data.compensations),
    toolCalls: run.data.toolCalls ?? [],
    retrievals: run.data.retrievals,
    ...(run.compacted === undefined ? {} : { compacted: run.compacted }),
    ...(run.traceUrl === undefined ? {} : { traceUrl: run.traceUrl }),
    ...(withRecord ? { record: recordOf(run) } : {}),
  };
  if (run.status === ExecutionStatus.Paused)
    return {
      ...base,
      status: ExecutionStatus.Paused,
      pending: run.pending.map(visiblePauseOf),
      isExternallyPaused: false,
    };
  if (run.finish === undefined)
    throw new AGBossError(
      `execution ${run.runId} ended with no finish: its graph did not end — a framework bug`,
    );
  return {
    ...base,
    status: ExecutionStatus.Finished,
    finish: finishOf(run.finish),
    output: run.output,
    pending: [],
  };
}

/**
 * The result with its record masked (#120 AC7): the root's own fields by its workflow's
 * observability policies, each child's record by its own chain's (#1150). `given` is what the execution was started with:
 * its input and its contexts, whose `sensitive` values its texts may quote (#1763).
 */
export async function maskedRecordOf(
  result: ExecutionOutput,
  deps: TreeDeps | undefined,
  given?: unknown,
): Promise<ExecutionOutput> {
  // its tokens are the tenant's, wherever the result is read
  return inTenant(result.tenantId, () => recordMasked(result, deps, given));
}

async function recordMasked(
  result: ExecutionOutput,
  deps: TreeDeps | undefined,
  given: unknown,
): Promise<ExecutionOutput> {
  const { record } = result;
  if (record === undefined) return result;
  // no deps at all: no policies, still no file bytes (#899 §0)
  if (deps === undefined)
    return { ...result, record: (await NO_OBSERVABILITY_MASK.value(record)) as typeof record };
  const masks = treeMasksFor(deps, result.executionId, record.children);
  const { scope, outdatedValues, compensations, toolCalls, retrievals, steps } = record;
  const { actionCalls, a2aCalls, lastError } = record;
  // the `sensitive` values it holds; those of a child were hidden when its error came to this execution
  const held = [given, result.output, scope, outdatedValues, actionCalls, a2aCalls, toolCalls];
  const hide = ownValuesHidden(deps, held);
  // its own data as the history keeps it (#1763), `result.output` as the flow gave it: the sensitive fields of its DTOs
  // and of its A2A peers' contracts hidden; a child's were when it ended
  const own = maskedOwnRecords(
    deps,
    {
      scope,
      outdatedValues,
      ...(actionCalls === undefined ? {} : { actionCalls }),
      ...(a2aCalls === undefined ? {} : { a2aCalls }),
      toolCalls,
      retrievals,
      steps,
    },
    result.tenantId,
    hide,
  );
  const errors = {
    compensations: shownEntriesOf(compensations, hide),
    ...(lastError === undefined ? {} : { lastError: shownErrorOf(lastError, hide) }),
  };
  // the mask keeps the record's shape: every string masked, nothing else changed; no policies,
  // still no file bytes (#899 §0)
  return {
    ...result,
    record: await maskedTreeRecordOf(
      { ...record, ...own, ...errors },
      masks,
      result.executionId,
      "value",
    ),
  };
}

/** Tells that a finished pass is reported without a part of its record. */
const partMissing = (
  deps: ReportingDeps,
  result: ExecutionOutput,
  what: string,
  error: unknown,
) => {
  const { executionId, tenantId } = result;
  const text = `execution ${executionId} is reported without ${what}: ${errorRecordOf(error).code}`;
  deps.log?.warn("execution.record-incomplete", text, { executionId, tenantId });
};

/** The deps of a workflow whose execution is reported, and the log that says what the report lacks. */
type ReportingDeps = TreeDeps & Pick<AgentExecutionDeps<string>, "pause" | "log">;

/**
 * The result of a pass that ran, for its caller: its record masked — or left out, when it cannot be: what the pass did is
 * done, and a rejected call would be made again (#1763).
 */
export async function reportedResultOf(
  result: ExecutionOutput,
  deps: ReportingDeps,
  given?: unknown,
): Promise<ExecutionOutput> {
  try {
    return await maskedRecordOf(result, deps, given);
  } catch (error) {
    partMissing(deps, result, "its record, which could not be masked", error);
    const { record, ...rest } = result;
    return record === undefined ? result : rest;
  }
}

/** The result of a tree that rests or ended with who answered its pauses — or without them, when they cannot be read. */
export async function answeredResultOf(
  result: ExecutionOutput,
  deps: ReportingDeps,
): Promise<ExecutionOutput> {
  try {
    return await withPauseAnswers(result, deps);
  } catch (error) {
    partMissing(deps, result, "the answers of its pauses", error);
    return result;
  }
}

/**
 * A result with its record's `pauses` (#267 S107) and each child's (S124 c): how each pause of its
 * tree was resolved, from the execution records — the permanent log, whatever the pause records'
 * retention removed — in the order they were asked, masked by the PII policies of the execution
 * that asked each (#1150: a child's by its chain's) like the rest of the record. A child's are the
 * pauses its own steps asked, in `result.children` and `result.record.children` alike; the log is
 * read only when one of them is reported.
 */
export async function withPauseAnswers(
  result: ExecutionOutput,
  deps: Pick<AgentExecutionDeps<string>, "pause"> & TreeDeps,
): Promise<ExecutionOutput> {
  const { record } = result;
  const log = deps.pause?.answers;
  if ((record === undefined && result.children.length === 0) || log === undefined) return result;
  const answers = await log.findPauseAnswersByTenantIdAndRootExecutionId(
    result.tenantId,
    result.executionId,
  );
  const masks = treeMasksFor(deps, result.executionId, record?.children ?? result.children);
  // the mask keeps the shape: every string masked, nothing else changed
  const masked = await inTenant(result.tenantId, () => maskedEntries(answers, masks, "value"));
  return withAnswers(result, masked);
}

/** The result with the tree's answers: the root's record's, and each child's own. */
function withAnswers(
  result: ExecutionOutput,
  answers: readonly PauseAnswerRecord[],
): ExecutionOutput {
  const { record } = result;
  const children = withChildPauses(result.children, answers);
  if (record === undefined) return { ...result, children };
  const recorded = {
    ...record,
    pauses: answers,
    children: withChildPauses(record.children, answers),
  };
  return { ...result, children, record: recorded };
}
