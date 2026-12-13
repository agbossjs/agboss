import { ComponentKind } from "./records.js";
import { withoutUndefined } from "../../types/defined.js";
import type { AgentMeta } from "../../components/meta-types.js";
import type { AgentDeclaration } from "../decorators/declaration.js";
import type { RuntimeGraph } from "./graph-model.js";

/**
 * The agents of a v2 workflow as assembly reads them: each `@Agent`'s options in the form the
 * config, the model registry and the agent loop are built from (`reasoning` is the config's
 * reasoning setting; `input` / `output` stay with the graph).
 */

function agentMetaOf(declaration: AgentDeclaration): AgentMeta {
  const { options, source } = declaration;
  return withoutUndefined({
    name: options.name,
    description: options.description,
    prompt: options.prompt,
    model: options.model,
    modelProvider: options.modelProvider,
    thinking: options.reasoning,
    temperature: options.temperature,
    maxTokens: options.maxTokens,
    promptVariables: options.promptVariables,
    cache: options.cache,
    maxModelCalls: options.executionLimits?.maxModelCalls,
    maxToolCalls: options.executionLimits?.maxToolCalls,
    loopPolicy: options.executionLimits?.loopPolicy,
    tools: options.tools,
    judges: options.judges,
    maxRetries: options.executionLimits?.maxRetries,
    rag: options.rag,
    source,
    piiPolicies: options.piiPolicies,
    excludePiiPolicies: options.excludePiiPolicies,
    guardrails: options.guardrails,
    excludeGuardrails: options.excludeGuardrails,
    toolInterceptors: options.toolInterceptors,
    excludeToolInterceptors: options.excludeToolInterceptors,
    memory: options.memory,
    files: options.files,
  });
}

/** Every agent of the graph, by node order (sorted by name). */
export function agentMetasOf(graph: RuntimeGraph): readonly AgentMeta[] {
  return [...graph.nodes.values()].flatMap((node) =>
    node.declaration.kind === ComponentKind.Agent ? [agentMetaOf(node.declaration)] : [],
  );
}
