import { ForkError } from "../core/error-families/fork-errors.js";
import { tenantRead } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import type { ExecutionHistoryRecord } from "../infrastructure/execution-history-types.js";
import type { Class } from "../components/injection.js";
import { ForkRun, FORK_RUN_KEY } from "../run/fork-run.js";
import type { BuiltApp } from "./create-app.js";
import { rehydrate } from "./fork-rehydrate.js";
import type { ForkExecutionOutput, ForkExecutionRequest, ForkProvenance } from "./fork-types.js";
import type { DryRunMocks } from "./simulate-types.js";
import type { ExecutionOptions, ExecutionOutput } from "./types.js";

/**
 * `app.fork` (#1621): a new execution that starts right before a step of a kept one, on the state its earlier steps
 * left — none of them runs again, so none is paid for or written twice. It is a dry run unless `dryRun: false` is
 * said, and then needs `allowSurrogateLiveEffects`, for what it rebuilds from is a masked record. It never moves
 * the source: the fork has an execution id and a thread of its own.
 */

/** What `app.fork` needs of its instance. */
export interface ForkSources {
  readonly history: ExecutionHistoryRepository;
  readonly workflows: readonly BuiltApp[];
  /** The instance's own `execute`: it routes the start to its workflow and answers a dry run. */
  readonly execute: (
    start: Class,
    input: unknown,
    options: ExecutionOptions,
  ) => Promise<ExecutionOutput>;
}

/** The record to fork from: an exported one the caller gives, else the history's; none → `fork.source-not-found`. */
async function sourceOf(
  sources: ForkSources,
  request: ForkExecutionRequest,
  tenantId: string,
): Promise<{ readonly record: ExecutionHistoryRecord; readonly isExported: boolean }> {
  const given = request.records?.find((one) => one.executionId === request.executionId);
  const found =
    given ?? (await sources.history.findByTenantIdAndExecutionId(tenantId, request.executionId));
  if (found === undefined) throw new ForkError.SourceNotFound({ executionId: request.executionId });
  return { record: found, isExported: given !== undefined };
}

/** The mocks a request lays over a dry run, by `group.name`. */
const mockNamesOf = (mocks: DryRunMocks | undefined): readonly string[] =>
  Object.entries(mocks ?? {}).flatMap(([group, table]) =>
    typeof table === "object" && table !== null
      ? Object.keys(table).map((name) => `${group}.${name}`)
      : [],
  );

/** The dry run a fork runs under: the caller's own, with the mocks of its overrides laid over its own. */
function dryRunOf(request: ForkExecutionRequest): ExecutionOptions["dryRun"] {
  const given = request.dryRun ?? true;
  if (given === false) return false;
  const own = typeof given === "object" ? given : {};
  const mocks = { ...own.mocks, ...request.overrides?.mocks };
  return { ...own, mocks };
}

export async function forkIn(
  sources: ForkSources,
  request: ForkExecutionRequest & { readonly tenantId?: string },
): Promise<ForkExecutionOutput> {
  const tenantId = request.tenantId ?? DEFAULT_TENANT_ID;
  // refused before anything is read: a live fork of a masked record is never made by accident
  if (request.dryRun === false && request.allowSurrogateLiveEffects !== true)
    throw new ForkError.SurrogateLiveRefused({ sourceKind: "masked-record" });
  return tenantRead(tenantId, async () => {
    const { record, isExported } = await sourceOf(sources, request, tenantId);
    const workflow = sources.workflows.find((one) => one.deps.config.name === record.workflow.name);
    if (workflow === undefined)
      throw new ForkError.SourceNotFound({ executionId: request.executionId });
    const state = rehydrate(record, workflow.deps.graph, request.fromStep);
    const startNode = workflow.deps.graph.nodes.get(record.start.name);
    if (startNode === undefined)
      throw new ForkError.UnknownStep({ nodeId: record.start.name, targets: [] });
    const options: ExecutionOptions = {
      dryRun: dryRunOf(request),
      tenant: { ...record.contexts.tenant },
      execution: { ...record.contexts.execution },
      configurable: { [FORK_RUN_KEY]: new ForkRun(record.executionId, state) },
      ...(request.signal === undefined ? {} : { signal: request.signal }),
      ...(request.onStream === undefined ? {} : { onStream: request.onStream }),
      ...(request.includeRecord === undefined ? {} : { includeRecord: request.includeRecord }),
    };
    const result = await sources.execute(startNode.component, state.startInput, options);
    return { ...result, fork: provenanceOf(record, state, isExported, request) };
  });
}

/** What the fork says of itself. */
function provenanceOf(
  record: ExecutionHistoryRecord,
  state: ReturnType<typeof rehydrate>,
  isExported: boolean,
  request: ForkExecutionRequest,
): ForkProvenance {
  return {
    sourceExecutionId: record.executionId,
    sourceThreadId: record.threadId,
    sourceStatus: record.status,
    sourceKind: isExported ? "exported-record" : "execution-history",
    isSurrogated: true,
    forkedFromStep: { nodeId: state.target.nodeId, visitNumber: state.target.visitNumber },
    skippedUpstreamSteps: state.skippedUpstreamSteps,
    rehydratedSlots: state.rehydratedSlots,
    appliedOverrides: { mocks: mockNamesOf(request.overrides?.mocks) },
  };
}
