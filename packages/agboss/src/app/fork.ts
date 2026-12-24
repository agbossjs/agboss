import { ForkError } from "../core/error-families/fork-errors.js";
import { tenantRead } from "../flow/context/context-values.js";
import { DEFAULT_TENANT_ID } from "../flow/context/tenant-context.js";
import type { ExecutionHistoryRepository } from "../infrastructure/execution-history.repository.js";
import type { Class } from "../components/injection.js";
import { ForkRun, FORK_RUN_KEY } from "../run/fork-run.js";
import { executionVersions } from "../run/versions.js";
import type { BuiltApp } from "./create-app.js";
import { rehydrate } from "./fork-rehydrate.js";
import { checkMockTargets, checkRequest, dryRunOf, mockNamesOf } from "./fork-request.js";
import { forkSourceOf, type FoundForkSource } from "./fork-source.js";
import { maskedStateOf, surrogatedRecord, type ForkMaskedState } from "./fork-surrogates.js";
import type {
  ForkExecutionOutput,
  ForkExecutionRequest,
  ForkProvenance,
  ForkRehydrated,
} from "./fork-types.js";
import type { ExecutionOptions, ExecutionOutput } from "./types.js";

/**
 * `app.fork` (#1621): a new execution that starts right before a step of a kept one, on the state its earlier steps
 * left — none of them runs again, so none is paid for or written twice. It is a dry run, on surrogates for what the
 * record holds masked. It never moves the source: the fork has an execution id and a thread of its own.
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

export async function forkIn(
  sources: ForkSources,
  request: ForkExecutionRequest & { readonly tenantId?: string },
): Promise<ForkExecutionOutput> {
  const tenantId = request.tenantId ?? DEFAULT_TENANT_ID;
  checkRequest(request);
  return tenantRead(tenantId, async () => {
    const source = await forkSourceOf(sources.history, request, tenantId);
    const { record } = source;
    const workflow = sources.workflows.find((one) => one.deps.config.name === record.workflow.name);
    if (workflow === undefined)
      throw new ForkError.SourceNotFound({ executionId: request.executionId });
    const { graph } = workflow.deps;
    // as the record holds it, for the fields a mask hid; and as the fork runs on it
    const kept = rehydrate(record, graph, request.fromStep);
    const forkable = surrogatedRecord(record, graph);
    const state = rehydrate(forkable.record, graph, request.fromStep);
    const start = graph.nodes.get(record.start.name)?.component;
    if (start === undefined)
      throw new ForkError.UnknownStep({ nodeId: record.start.name, targets: [] });
    const dryRun = dryRunOf(request);
    checkMockTargets(dryRun.mocks, workflow, sources.workflows);
    const run = new ForkRun(record.executionId, state, forkable.fileTranscripts);
    const result = await sources.execute(start, state.startInput, {
      dryRun,
      // last, so the run is never another tenant's than the one the call was allowed for
      tenant: { ...record.contexts.tenant, tenantId },
      execution: { ...record.contexts.execution },
      configurable: { [FORK_RUN_KEY]: run },
      ...callOptionsOf(request),
    });
    const masked = maskedStateOf(kept, state);
    const mocks = mockNamesOf(dryRun.mocks);
    return { ...result, fork: provenanceOf(source, workflow, state, { masked, mocks }) };
  });
}

const callOptionsOf = ({
  signal,
  onStream,
  includeRecord,
}: ForkExecutionRequest): Pick<ExecutionOptions, "signal" | "onStream" | "includeRecord"> => ({
  ...(signal === undefined ? {} : { signal }),
  ...(onStream === undefined ? {} : { onStream }),
  ...(includeRecord === undefined ? {} : { includeRecord }),
});

/** The workflow the source ran beside the one the fork runs. */
function workflowsOf({ record }: FoundForkSource, { deps }: BuiltApp): ForkProvenance["workflow"] {
  const source = { version: record.workflow.version, configHash: record.workflow.configHash };
  const current = {
    version: deps.config.version,
    configHash: executionVersions(deps).configHash,
  };
  const isChanged = source.version !== current.version || source.configHash !== current.configHash;
  return { source, current, isChanged };
}

/** What the fork says of itself. */
function provenanceOf(
  source: FoundForkSource,
  workflow: BuiltApp,
  state: ForkRehydrated,
  { masked, mocks }: { readonly masked: ForkMaskedState; readonly mocks: readonly string[] },
): ForkProvenance {
  const { record, isExported } = source;
  return {
    sourceExecutionId: record.executionId,
    sourceThreadId: record.threadId,
    sourceStatus: record.status,
    sourceKind: isExported ? "exported-record" : "execution-history",
    isSurrogated: masked.maskedFields.length > 0,
    ...masked,
    workflow: workflowsOf(source, workflow),
    hasThreadMemory: false,
    forkedFromStep: { nodeId: state.target.nodeId, visitNumber: state.target.visitNumber },
    skippedUpstreamSteps: state.skippedUpstreamSteps,
    rehydratedSlots: state.rehydratedSlots,
    appliedOverrides: { mocks },
  };
}
