import { lazyLoad } from "../infrastructure/clock.js";
import { withAgentFiles } from "../files/assemble-files.js";
import type { AgentsConfigOf } from "../config/types.js";
import {
  memoryOf,
  optionsOf,
  patchedConfig,
  patchedPrompts,
  profiledBundle,
  type WorkflowPatch,
} from "./profiled.js";
import { validateAgentsConfig } from "../config/types.js";
import { throwIfViolated } from "../graph/rule-error.js";
import { configBoundViolations } from "../models/token-bound-rules.js";
import { loopPolicyViolations } from "../graph/agent-loop/limits.js";
import { analyseWorkflow, type FlowAnalysis } from "../flow/analyse/analyse.js";
import { maxStepsOf as stepsLimitOf } from "../flow/analyse/steps.js";
import { agentMetasOf } from "../flow/runtime/agents.js";
import type { RuntimeGraph } from "../flow/runtime/graph-model.js";
import { loadRouters } from "../flow/runtime/routers.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { HoldPolicy } from "../application/hold-policy.js";
import { askOf, toolClassesOf } from "./workflow-tool-classes.js";
import { providerModulesOf, ragParts, toolBuilder } from "./runtime.js";
import {
  a2aContractsOf,
  mcpOf,
  mcpPartsOf,
  mcpServersIn,
  reachedClassesOf,
} from "./assemble-tools.js";
import { rememberPeerDtos } from "../pii/record-dtos.js";
import { checkedRagClassesOf } from "./rag.js";
import type { Class, Provider, Token } from "./injection.js";
import type { ProviderModule } from "./container/registrations.js";
import { containerPartsOf, toolDependenciesOf } from "./assemble-parts.js";
import { checkComponents, componentClassesOf, promptsOf } from "./assemble-checks.js";
import type { AgentMeta, WorkflowMeta } from "./meta-types.js";
import type { ApplicationStorage } from "../storage/storage-assembly.js";
import { channelPartsOf } from "./channel-parts.js";
import { checkedChannelsOf, createdClassesOf } from "./channel-parts.js";
import { PromptLoader } from "./prompt-render.js";
import { configDefaultsOf, moduleOf, workflowDeclarationOf } from "./module.js";
import { cascadeDefaults, type DefaultsLevels } from "../config/defaults.js";
import type { PromptVariables } from "./prompt-variables.js";
import { judgePartsOf, judgeSettingsOf, type AssembledJudges } from "./judge-parts.js";
import { agentSettings } from "./agent-settings.js";
import { memoriesFor, policyPartsOf, type CompactionConfigPart } from "./policy-parts.js";
import {
  cascadedConfigOf,
  levelCascadeOf,
  resolverOf,
  workflowModelPartsOf,
  checkedJudgesOf,
} from "./model-parts.js";
import { settingsOf } from "./workflow-settings.js";
import { graphOf } from "./assemble-graph.js";
import type { AssembledMemories } from "../memory/assembly.js";
import { workflowWindowOf } from "../memory/memory.decorator.js";

/** The application a workflow is assembled in: its name, `defaults` and providers (its model providers). */
type WorkflowOwner = NonNullable<DefaultsLevels["application"]> & {
  /** The `@Application` class being assembled: its workflow's bundle remembers it (two may list one workflow). */
  readonly application?: Class;
  /** `@Application({ storage })`: the bundle's container outside an application reads it. */
  readonly storage?: ApplicationStorage | undefined;
  readonly providers?: readonly Provider[];
  /** `@Application({ piiPolicies })`: every agent's and router's, before the workflow's own (#120). */
  readonly piiPolicies?: readonly Class[];
  /** What the selected profiles (`src/config/`) change of this workflow: its owner as it sees it. */
  readonly patch?: WorkflowPatch;
  /** `@Application({ workflows })`: the ways into a child, for the PII policies it inherits (#1150). */
  readonly workflows?: readonly Class[];
  /** `@Application({ guardrails })`: every agent's and model router's (#120). */
  readonly guardrails?: readonly Class[];
  /** `@Application({ toolInterceptors })`: every agent's tool calls (#384). */
  readonly toolInterceptors?: readonly Class[];
  /** `@Application({ modelProvider })`: the provider of every model that names none (#1313). */
  readonly modelProvider?: Class;
  /** `@Application({ holdPolicy })`: what a workflow's own `holdPolicy` is read over (#1571: whether a missing input is asked for). */
  readonly holdPolicy?: HoldPolicy;
  /** `@Application({ promptVariables })`: under every workflow's and component's own (#1347c). */
  readonly promptVariables?: PromptVariables;
};

function configOf(
  bundle: WorkflowMeta,
  agents: readonly AgentMeta[],
  names: ReadonlyMap<Class, string>,
  judges: AssembledJudges,
  memories: AssembledMemories & CompactionConfigPart,
): AgentsConfigOf<string> {
  return {
    name: bundle.name,
    version: bundle.version,
    defaults: bundle.defaults,
    ...(Object.keys(memories.settings).length === 0 ? {} : { memories: memories.settings }),
    ...judgeSettingsOf(judges.classes),
    agents: Object.fromEntries(
      agents.map((agent) => [
        agent.name,
        agentSettings(agent, names, bundle.memoryOverrides, bundle.loopPolicy),
      ]),
    ),
  };
}

/** The config's bounds — a ceiling that is no whole number, a thinking with no budget (#1462) — before its schema reads it. */
function validatedConfig(config: AgentsConfigOf<string>, names: readonly string[]): void {
  throwIfViolated([...configBoundViolations(config), ...loopPolicyViolations(config)]);
  validateAgentsConfig(config, names);
}

/** Steps per execution: `executionLimits.maxSteps` as the profiles leave it, else (agents + routers + actions + external tasks) × 3. */
const maxStepsOf = (
  workflow: Class,
  graph: RuntimeGraph,
  owner: WorkflowOwner | undefined,
): number =>
  stepsLimitOf(graph.analysis.graph, optionsOf(owner?.patch).executionLimitsOf(workflow).maxSteps);

/** The application that assembles the workflow and its storage, for a run on its own to read (none: assembled on its own). */
const applicationPartsOf = (owner: WorkflowOwner | undefined) =>
  owner?.application === undefined
    ? {}
    : { application: owner.application, storage: owner.storage };

/**
 * The workflow's module with its defaults merged over its application's (#261 cascade) — its
 * window too: its `memory`'s (#1303).
 */
function withApplicationDefaults(
  bundle: WorkflowMeta,
  workflow: Class,
  owner: WorkflowOwner | undefined,
): WorkflowMeta {
  const { options } = workflowDeclarationOf(workflow);
  const modelCascade = levelCascadeOf(options, owner);
  if (owner === undefined) return { ...bundle, modelCascade };
  const defaults = cascadeDefaults(owner.defaults, options.defaults);
  return {
    ...bundle,
    ...applicationPartsOf(owner),
    defaults: configDefaultsOf(
      defaults,
      workflowWindowOf(memoryOf(options, owner.patch), owner.patch?.memoryOverrides),
    ),
    ...(defaults?.tools?.loopPolicy === undefined ? {} : { loopPolicy: defaults.tools.loopPolicy }),
    modelCascade,
  };
}

/** The workflow's module over its application's defaults, and its paths analysed with them. */
function analysedModule(
  workflow: Class,
  owner: WorkflowOwner | undefined,
): { readonly bundle: WorkflowMeta; readonly analysis: FlowAnalysis } {
  const applicationDefaults = owner?.defaults;
  return {
    bundle: withApplicationDefaults(moduleOf(workflow), workflow, owner),
    analysis: analyseWorkflow(workflow, {
      ...(applicationDefaults === undefined ? {} : { applicationDefaults }),
      limits: optionsOf(owner?.patch).executionLimitsOf,
    }),
  };
}

/** The workflow's module, its runtime graph and its agents: its paths analysed with the defaults it cascades. */
function graphedModule(workflow: Class, owner: WorkflowOwner | undefined) {
  const { bundle: declared, analysis } = analysedModule(workflow, owner);
  const bundle = profiledBundle(declared, owner?.patch);
  const graph = graphOf(analysis, workflow, owner);
  return { bundle, graph, agents: agentMetasOf(graph) };
}

/** The tools' names with every rule of them checked (#336, #1527); its rules load with the first assembly. */
const checkedToolNamesOf = async (
  ...args: Parameters<typeof import("./tool-link-rules.js").checkedToolNames>
): Promise<Map<Class, string>> =>
  (await lazyLoad(import("./tool-link-rules.js"))).checkedToolNames(...args);

/**
 * Assembles a v2 `@Workflow` class into the workflow the core runs (#272): its paths analysed (every
 * rule, all violations at once — before any model call), router and agent texts loaded, config,
 * prompts, tools, MCP; resumes from `settings()`. `application` = the providers of its
 * `@Application` (and of the other workflows): its dependencies may come from them; `owner` = the
 * application itself — its `defaults` and its model providers, each model resolved to one (#266).
 * `contexts` = its context classes (#261), which components may inject.
 */
export async function workflowOf(
  workflow: Class,
  application: readonly ProviderModule[] = [],
  owner?: WorkflowOwner,
  contexts: readonly Token[] = [],
  env: NodeJS.ProcessEnv = process.env,
): Promise<AssembledWorkflow> {
  const { bundle, graph, agents } = graphedModule(workflow, owner);
  const loader = PromptLoader.of(bundle, owner, env);
  const resolver = resolverOf(bundle, agents);
  const routers = await loadRouters(graph, loader, bundle.defaults.router?.model, resolver);
  const tools = toolClassesOf(bundle, agents, graph, askOf(workflow, owner));
  const rags = await checkedRagClassesOf(bundle, agents, tools.local);
  const { judges, modelPrompts } = await checkedJudgesOf(bundle, agents, loader, graph, rags);
  const sources = { workflow, bundle, owner, agents, graph, loader };
  const policies = await policyPartsOf({ ...sources, resolver });
  const memories = await memoriesFor({ bundle, agents, graph, loader });
  const modules = [...providerModulesOf(bundle), ...application];
  const replyInterpreters = await checkedChannelsOf(workflow, modules, owner, loader, resolver);
  const created = createdClassesOf(graph, policies.classes, replyInterpreters, memories);
  const components = componentClassesOf(bundle, agents, tools, rags, created, modules, owner);
  const files = { ...sources, pii: policies.assembled.pii, options: optionsOf(owner?.patch) };
  const reached = reachedClassesOf(components, modules);
  const mcp = mcpOf(mcpServersIn(reached), files.options);
  // an A2A peer's contract DTOs are masked in the kept records as the paths' are (review-014 B2)
  rememberPeerDtos(graph, a2aContractsOf(reached, modules));
  checkComponents(bundle, { components, modules, mcp, contexts });
  const names = await checkedToolNamesOf(bundle, tools, agents);
  const plain = withAgentFiles(configOf(bundle, agents, names, judges, memories), files);
  const config = cascadedConfigOf(patchedConfig(plain, owner?.patch), bundle, agents, resolver);
  validatedConfig(config, [...names.values()]);
  return {
    config,
    graph,
    maxSteps: maxStepsOf(workflow, graph, owner),
    ...containerPartsOf(bundle),
    ...policies.assembled,
    ...channelPartsOf(bundle, tools, modules),
    ...workflowModelPartsOf(
      { owner, bundle, agents, config, routers, graph, resolver, modelPrompts },
      { ...policies.models, replyInterpreters, rags },
    ),
    onIncompatibleResume: settingsOf(workflow).onIncompatibleResume,
    routers,
    prompts: patchedPrompts(await promptsOf(agents, loader), owner?.patch),
    tools: toolBuilder(bundle, tools),
    ...(rags.length === 0 ? {} : { ragClasses: rags, ...ragParts(bundle, agents, rags) }),
    ...judgePartsOf(bundle, judges),
    ...mcpPartsOf(mcp),
    toolDependencies: toolDependenciesOf(bundle, tools.local, names),
    memories,
  };
}
