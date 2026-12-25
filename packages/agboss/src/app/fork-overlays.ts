import { ConfigError } from "../core/error-families/config-errors.js";
import type { Class } from "../components/injection.js";
import {
  inputInInstructions,
  pathAsText,
  unknownVariables,
  type PromptProblem,
} from "../components/prompt-problems.js";
import { normalisePromptText } from "../components/prompt-render.js";
import type { PromptOverride } from "../config/overlay-types.js";
import { childrenFirst, withChildWorkflows } from "../flow/analyse/child-workflow.js";
import type { LoadedGuardrail } from "../guardrails/loaded.js";
import {
  modelNamedBy,
  overlaidProvider,
  type ComponentModelOverride,
} from "../models/model-cascade.js";
import {
  isModelProviderClass,
  modelProviderOf,
  type ModelProviderType,
} from "../models/model-provider.decorator.js";
import type { AssembledWorkflow } from "../workflow.js";
import type { AppDeps } from "./app-deps.js";
import type { BuiltApp } from "./create-app.js";
import { checkTargets, unknownTarget } from "./fork-override-targets.js";
import type { ForkOverrides } from "./fork-types.js";

/**
 * The prompts and models a fork runs with in place of the declared ones (#1621): the workflow and its children as
 * assembled, with the named components changed, checked as an assembly checks them — and run by the instance that is
 * already up, so no component, store or MCP server is made twice and nothing the application itself runs on changes.
 */

/** The overrides as they are laid over a workflow: prompt texts by agent, models by component name. */
interface Overlay {
  readonly prompts: ReadonlyMap<string, string>;
  readonly models: ReadonlyMap<string, ComponentModelOverride>;
  /** Every model provider the application's workflows can reach, by its `name`. */
  readonly providers: ReadonlyMap<string, ModelProviderType>;
}

/** What a model use says of its model. */
interface NamedModel {
  readonly model: string;
  readonly modelProvider?: string | undefined;
  readonly unpriced?: true | undefined;
}

// --- what the overrides say ------------------------------------------------------------------------------------

/** The text of a prompt override, checked as a prompt written in the code is; every problem goes into `problems`. */
function promptOf(agent: string, override: PromptOverride, problems: PromptProblem[]): string {
  const text = typeof override === "string" ? override : override.inline;
  const where = `overrides.prompts.${agent}`;
  problems.push(
    ...pathAsText(where, text),
    ...inputInInstructions(where, text),
    ...unknownVariables(where, text, []),
  );
  return normalisePromptText(text);
}

function promptsOf(overrides: ForkOverrides): Overlay["prompts"] {
  const problems: PromptProblem[] = [];
  const texts = Object.entries(overrides.prompts ?? {}).map(
    ([agent, override]) => [agent, promptOf(agent, override, problems)] as const,
  );
  if (problems.length > 0) throw new ConfigError.Prompt({ problems });
  return new Map(texts);
}

/** `"[provider:]model"`: what is before the first colon is a provider only when the application has one of that name. */
function modelOverrideOf(
  override: ComponentModelOverride | string,
  providers: Overlay["providers"],
): ComponentModelOverride {
  if (typeof override !== "string") return override;
  const at = override.indexOf(":");
  const provider = override.slice(0, Math.max(at, 0));
  return providers.has(provider)
    ? { modelProvider: provider, model: override.slice(at + 1) }
    : { model: override };
}

const providersOf = (workflows: readonly BuiltApp[]): Overlay["providers"] =>
  new Map(
    workflows
      .flatMap((one) => one.bundle.modelProviders)
      .map((cls) => [modelProviderOf(cls).name, cls]),
  );

// --- one workflow under them -----------------------------------------------------------------------------------

/** The provider class an override names, by its class or its name. */
function providerClassOf(overlay: Overlay, named: string | Class): ModelProviderType {
  const found =
    typeof named === "function"
      ? isModelProviderClass(named)
        ? named
        : undefined
      : overlay.providers.get(named);
  if (found === undefined)
    throw unknownTarget("modelProvider", typeof named === "function" ? named.name : named);
  return found;
}

/** A model use under its override: the vendor's name of the model its provider serves, and that provider's price mark. */
function overriddenUse<T extends NamedModel>(
  bundle: AssembledWorkflow,
  overlay: Overlay,
  use: T,
  override: ComponentModelOverride | undefined,
): T {
  if (override === undefined) return use;
  const named = override.modelProvider ?? use.modelProvider;
  const model = override.model ?? use.model;
  if (named === undefined) return { ...use, model };
  const declared = modelProviderOf(providerClassOf(overlay, named));
  const options = overlaidProvider(declared, bundle.providerOverlays?.[declared.name]);
  return {
    ...use,
    model: modelNamedBy(options, model) ?? model,
    modelProvider: options.name,
    unpriced: options.cost === undefined ? true : undefined,
  };
}

const mapped = <T>(
  record: Readonly<Record<string, T>>,
  change: (value: T, name: string) => T,
): Record<string, T> =>
  Object.fromEntries(Object.entries(record).map(([name, value]) => [name, change(value, name)]));

/** The workflow as assembled with every component an override names changed; what it does not have is left to `checkTargets`. */
function overlaidBundle(bundle: AssembledWorkflow, overlay: Overlay): AssembledWorkflow {
  const changed = <T extends NamedModel>(use: T, name: string): T =>
    overriddenUse(bundle, overlay, use, overlay.models.get(name));
  const guardrailOf = (one: LoadedGuardrail): LoadedGuardrail =>
    one.kind === "model" ? changed(one, one.name) : one;
  const { config, guardrails, arbiters } = bundle;
  const providers = [...overlay.models.values()].flatMap((one) =>
    one.modelProvider === undefined ? [] : [providerClassOf(overlay, one.modelProvider)],
  );
  return {
    ...bundle,
    config: {
      ...config,
      agents: mapped(config.agents, changed),
      ...(config.judges === undefined ? {} : { judges: mapped(config.judges, changed) }),
    },
    prompts: mapped(bundle.prompts, (text, agent) => overlay.prompts.get(agent) ?? text),
    routers: bundle.routers.map((router) => changed(router, router.name)),
    ...(arbiters === undefined ? {} : { arbiters: arbiters.map((one) => changed(one, one.name)) }),
    ...(guardrails === undefined
      ? {}
      : {
          guardrails: {
            guardrails: guardrails.guardrails.map(guardrailOf),
            byElement: new Map(
              [...guardrails.byElement].map(([element, sides]) => [
                element,
                { input: sides.input.map(guardrailOf), output: sides.output.map(guardrailOf) },
              ]),
            ),
          },
        }),
    modelProviders: [...new Set([...bundle.modelProviders, ...providers])],
  };
}

// --- the tree a fork runs on -----------------------------------------------------------------------------------

/** A workflow and its child workflows, every child before its parents. */
function treeOf(workflow: BuiltApp, workflows: readonly BuiltApp[]): readonly BuiltApp[] {
  const byClass = new Map(workflows.map((one) => [one.bundle.graph.type, one]));
  return childrenFirst(withChildWorkflows([workflow.bundle.graph.type])).flatMap(
    (type) => byClass.get(type) ?? [],
  );
}

/**
 * The workflow a fork runs on: the one the instance has when nothing of its prompts or models is overridden, else that
 * one over parts of its own. A name no workflow of the tree has is `fork.unknown-override-target`, a prompt that breaks a
 * prompt rule `ConfigError.Prompt`, a setting its new model does not support what the assembly throws — each before any
 * model call.
 */
export async function overlaidWorkflowOf(
  workflow: BuiltApp,
  workflows: readonly BuiltApp[],
  overrides: ForkOverrides = {},
): Promise<BuiltApp> {
  const { prompts: texts, models: named } = overrides;
  if (texts === undefined && named === undefined) return workflow;
  const tree = treeOf(workflow, workflows);
  checkTargets(overrides, tree);
  const prompts = promptsOf(overrides);
  const providers = providersOf(workflows);
  const models = new Map(
    Object.entries(named ?? {}).map(([name, one]) => [name, modelOverrideOf(one, providers)]),
  );
  if (prompts.size === 0 && models.size === 0) return workflow;
  const made = new Map<Class, AppDeps>();
  let last = workflow;
  for (const one of tree) {
    const bundle = overlaidBundle(one.bundle, { prompts, models, providers });
    const deps = await one.deps.overlaidWith(bundle, (type) => made.get(type));
    made.set(bundle.graph.type, deps);
    last = one === workflow ? one.over(bundle, deps) : last;
  }
  return last;
}
