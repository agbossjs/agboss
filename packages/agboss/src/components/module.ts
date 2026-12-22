import { ComponentKind } from "../flow/runtime/records.js";
import { ConfigError } from "../core/error-families/config-errors.js";
import { workflowWindowOf } from "../memory/memory.decorator.js";
import { withoutUndefined } from "../types/defined.js";
import type { AgentsConfig, ChatDefaults, RouterModel } from "../config/types.js";
import { declarationOf, type WorkflowDeclaration } from "../flow/decorators/declaration.js";
import type { ModelDefaults, ToolDefaults, WorkflowDefaults } from "../flow/decorators/workflow.js";
import { DEFAULT_UNCOMPACTED_TURNS, type UncompactedTurns } from "../memory/memory.decorator.js";
import type { Class } from "./injection.js";
import type { WorkflowMeta } from "./meta-types.js";

/**
 * The module of a v2 `@Workflow` (#272): its services, MCP servers, channels, observers, policies,
 * memory and prompt variables, in the form the config and the container read. One object per
 * workflow class — the container is keyed on it.
 */

/** A model's temperature when neither the component nor `defaults.models` sets one. */
export const DEFAULT_TEMPERATURE = 0;

/** A router model by id: a chat model asked for JSON (a decision model is told by its provider's driver at assembly). */
export const routerModelOfId = (model: string): RouterModel => ({ kind: "llm", model });

const chatDefaultsOf = (models: ModelDefaults | undefined): ChatDefaults =>
  withoutUndefined({
    temperature: models?.temperature ?? DEFAULT_TEMPERATURE,
    maxTokens: models?.maxTokens,
    thinking: models?.reasoning,
    cache: models?.cache,
  });

/**
 * The config's defaults: the cascaded `defaults` and the workflow's window — its `memory`'s
 * `uncompactedTurns`, else `DEFAULT_UNCOMPACTED_TURNS` (#1303).
 */
/** The tool defaults the config holds: the counts, never the loop policy (#1525). */
const toolSettingsOf = (tools: ToolDefaults): AgentsConfig["defaults"]["tools"] =>
  withoutUndefined({ maxToolCalls: tools.maxToolCalls, maxResultSize: tools.maxResultSize });

export function configDefaultsOf(
  defaults: WorkflowDefaults | undefined,
  uncompactedTurns: UncompactedTurns | undefined,
): AgentsConfig["defaults"] {
  return withoutUndefined({
    uncompactedTurns: uncompactedTurns ?? DEFAULT_UNCOMPACTED_TURNS,
    models: chatDefaultsOf(defaults?.models),
    router: defaults?.router === undefined ? undefined : routerModelOfId(defaults.router.model),
    // the loop policy holds tool classes: an agent's settings take it by name (#1525)
    tools: defaults?.tools === undefined ? undefined : toolSettingsOf(defaults.tools),
    actions: defaults?.actions,
  });
}

const modules = new WeakMap<Class, WorkflowMeta>();

/** A class's v2 `@Workflow` declaration; anything else is an error naming the fix. */
export function workflowDeclarationOf(workflow: Class): WorkflowDeclaration {
  const declaration = declarationOf(workflow);
  if (declaration?.kind !== ComponentKind.Workflow) {
    throw new ConfigError.Component({
      message: `${workflow.name || "(anonymous class)"} is not a @Workflow class — decorate it with @Workflow({ name, version, flow })`,
    });
  }
  return declaration;
}

/** The module of a `@Workflow` class (cached per class). */
export function moduleOf(workflow: Class): WorkflowMeta {
  const cached = modules.get(workflow);
  if (cached !== undefined) return cached;
  const { options, source } = workflowDeclarationOf(workflow);
  const module: WorkflowMeta = withoutUndefined({
    type: workflow,
    name: options.name,
    version: options.version,
    source,
    defaults: configDefaultsOf(options.defaults, workflowWindowOf(options.memory)),
    loopPolicy: options.defaults?.tools?.loopPolicy,
    piiPolicies: options.piiPolicies,
    excludePiiPolicies: options.excludePiiPolicies,
    guardrails: options.guardrails,
    toolInterceptors: options.toolInterceptors,
    excludeToolInterceptors: options.excludeToolInterceptors,
    memory: options.memory,
    providers: options.providers,
    services: options.services,
    promptVariables: options.promptVariables,
    features: options.features,
  });
  modules.set(workflow, module);
  return module;
}
