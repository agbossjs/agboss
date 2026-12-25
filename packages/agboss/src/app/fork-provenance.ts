import type { RebuiltFork } from "./fork.js";
import { workflowsOf } from "./fork-graph.js";
import { dryRunOf, mockNamesOf } from "./fork-request.js";
import { sourceEffectsOf } from "./fork-source-effects.js";
import type { ForkExecutionRequest, ForkProvenance } from "./fork-types.js";

/** What a fork says of itself (#1621): what it is made of, before its first step and in its result. */

/** Who the operator is that asked for a thread whatever its owner is. */
const operatorOf = ({ anyOwner, actor }: ForkExecutionRequest): string | undefined =>
  anyOwner === true ? actor?.id : undefined;

export function provenanceOf(
  request: ForkExecutionRequest,
  { source, state, masked, effects, memory }: RebuiltFork,
): ForkProvenance {
  const { record, workflow, kind, isRaw, isVouched } = source;
  const { overrides = {}, boundaryMode = "live" } = request;
  const operator = operatorOf(request);
  return {
    ...(operator === undefined ? {} : { operator }),
    sourceExecutionId: record.executionId,
    sourceThreadId: record.threadId,
    sourceStatus: record.status,
    sourceKind: kind,
    isVouched,
    isSurrogated: !isRaw && masked.maskedFields.length > 0,
    ...masked,
    workflow: workflowsOf(record, workflow.deps),
    hasThreadMemory: memory !== undefined,
    forkedFromStep: { nodeId: state.target.nodeId, visitNumber: state.target.visitNumber },
    skippedUpstreamSteps: state.skippedUpstreamSteps,
    rehydratedSlots: state.rehydratedSlots,
    effects,
    sourceEffects: sourceEffectsOf(record, workflow.deps.graph, state, workflow.bundle.toolClasses),
    appliedOverrides: {
      prompts: Object.keys(overrides.prompts ?? {}),
      models: Object.keys(overrides.models ?? {}),
      mocks: request.dryRun === false ? [] : mockNamesOf(dryRunOf(request).mocks),
    },
    boundaryMode,
  };
}
