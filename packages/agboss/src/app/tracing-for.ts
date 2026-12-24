import type { TracerProvider } from "@opentelemetry/api";
import { observabilityMaskOf } from "../pii/observability-mask.js";
import { PiiPolicySet } from "../pii/policy-set.js";
import { tracingOf, type ExecutionTracing, type TracingAdapter } from "../tracing/index.js";
import type { ValuesMaskOf } from "../tracing/types.js";
import type { PiiRuntime } from "../pii/runtime.js";
import type { TreeRules } from "../pii/tree-rules.js";
import type { AgentsConfigOf } from "../config/types.js";
import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { WorkflowDepsParts } from "./app-deps.js";
import { withChainedChildren } from "./pii-chain.js";
import { rulesOfTree } from "./record-masks.js";

type TracedPii = Pick<PiiRuntime, "observability" | "contextValuesOf" | "fieldKey">;

/** The mask of the values an execution's contexts mark `sensitive`: hidden in its spans as in what its models read. */
const valuesMaskFor =
  (pii: TracedPii): ValuesMaskOf =>
  (contexts) => {
    const values = pii.contextValuesOf(contexts);
    return values.length === 0
      ? undefined
      : observabilityMaskOf(new PiiPolicySet([], pii.fieldKey).withValues(values));
  };

/**
 * A workflow's tracing (#1324f, #1130): its spans go to the application instance's `tracerProvider`
 * only (`parts.infrastructure` is one per instance), masked by its tree's `sensitive` fields (#1763), its policies
 * and the sensitive values of the execution.
 */
const tracingFor = (
  options: { readonly tracerProvider?: TracerProvider | TracingAdapter },
  { pii, rules }: { readonly pii: PiiRuntime; readonly rules: TreeRules },
  workflow: string,
  parts: { readonly infrastructure: object },
): Promise<ExecutionTracing | undefined> =>
  tracingOf(
    options.tracerProvider,
    { traceData: (data) => pii.observability.traceData(data), rules },
    { workflow, owner: parts.infrastructure, valuesMaskOf: valuesMaskFor(pii) },
  );

/** What a workflow's tree is told by: its children's deps under its chain (#1150), its `sensitive` fields' rules and its tracing. */
export async function toldTreeOf(
  options: Parameters<typeof tracingFor>[0],
  { graph }: Pick<AssembledWorkflow, "graph">,
  own: {
    readonly config: AgentsConfigOf<string>;
    readonly contexts: RuntimeContexts;
    readonly pii: PiiRuntime;
  },
  parts: WorkflowDepsParts,
): Promise<{
  readonly chained: WorkflowDepsParts;
  readonly treeRules: TreeRules;
  readonly tracing: ExecutionTracing | undefined;
}> {
  const chained = withChainedChildren(parts, own.pii);
  const treeRules = rulesOfTree({ ...own, graph, childDepsOf: chained.childDepsOf });
  const told = { pii: own.pii, rules: treeRules };
  return {
    chained,
    treeRules,
    tracing: await tracingFor(options, told, own.config.name, parts),
  };
}
