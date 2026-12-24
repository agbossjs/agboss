import {
  resolvedAskMissingInput,
  type ResolvedAskMissingInput,
} from "../application/hold-policy-ask.js";
import type { HoldPolicy } from "../application/hold-policy.js";
import { HoldMissingInputTask } from "../channels/hold-targets.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { toolsOf } from "./assemble-tools.js";
import type { ToolClasses } from "./assemble-checks.js";
import { questionRolesOf } from "./channel-parts.js";
import type { Class } from "./injection.js";
import type { AgentMeta, WorkflowMeta } from "./meta-types.js";
import { workflowDeclarationOf } from "./module.js";

/**
 * The agents' tool classes, and the question roles asked — by the flow's steps (#659) and by the
 * agents' tool loops (#712).
 */
export function toolClassesOf(
  bundle: WorkflowMeta,
  agents: readonly AgentMeta[],
  graph: RuntimeGraph,
  ask: ResolvedAskMissingInput,
): ToolClasses {
  const tools = toolsOf(bundle, agents);
  // the ask for a missing input (#1571) is a pause target the workflow's channels serve, like a question role
  const asked = ask.enabled ? [HoldMissingInputTask] : [];
  const questions = [...new Set([...questionRolesOf(graph), ...(tools.asked ?? []), ...asked])];
  // an ask that is off is kept only to tell why (`[ask.channel-ignored]`, `agboss describe`)
  const isTold = ask.enabled || (ask.channelIgnoredAt?.length ?? 0) > 0;
  return { ...tools, questions, ...(isTold ? { askMissingInput: ask } : {}) };
}

/** `@Workflow({ holdPolicy })` of the workflow, read over the application's: whether a missing input is asked for (#1571). */
export const askOf = (
  workflow: Class,
  owner: { readonly holdPolicy?: HoldPolicy } | undefined,
): ResolvedAskMissingInput =>
  resolvedAskMissingInput(owner?.holdPolicy, workflowDeclarationOf(workflow).options.holdPolicy);
