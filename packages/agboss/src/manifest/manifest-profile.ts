import { sentTemperatureOf } from "../models/sampling.js";
import { canonicalDigest, sha256Hex, withoutKey } from "../trust/canonical.js";
import { modelIdentityDigest } from "../trust/digests.js";
import { versionOf } from "../turns/index.js";
import type { AssembledApplication } from "../application/assemble.js";
import { describedApplicationOf } from "../describe/application.js";
import { describedLimitsOf } from "../describe/limits.js";
import { configSnapshot, childSourcesIn } from "../run/versions.js";
import { APP_DEFAULT_PROFILE, selectedProfilesOf } from "../config/profile-names.js";
import { resolveSettings } from "../llm/registry.js";
import { promptTextOf } from "../components/prompt-render.js";
import { isModelProviderClass, modelProviderOf } from "../models/model-provider.decorator.js";
import type { AssembledWorkflow } from "../workflow.js";
import { embeddingSlotsOf } from "./embedding-slots.js";
import { plainDataOf } from "./plain-data.js";
import { toolPromptFactsOf } from "../components/tool-links.js";
import {
  SnapshotKind,
  type ManifestModel,
  type ManifestPrompt,
  type ProfileManifest,
} from "./manifest-types.js";

/**
 * What a profile resolves to, computed from the assembled application (#1461, ADR-0042): the same function
 * `agboss build` seals into the manifest and start recomputes to compare. Nothing here reads a file, the
 * network or the clock, and nothing prints a value of the environment: a prompt as a digest of the text the
 * model reads, a model as its identity, the runtime configuration as one digest.
 */

/** The canonical key of a profile selection a gate policy names (`prod+economy` is `prod,economy`); fails closed on a malformed name. */
export const canonicalProfileKeyOf = (selection: string): string =>
  selectedProfilesOf(selection, APP_DEFAULT_PROFILE).names.join(",");

/** The canonical key of the profiles an application was assembled under: `prod`, `prod,economy`. */
export const profileKeyOf = (assembled: Pick<AssembledApplication, "profileSelection">): string =>
  selectedProfilesOf(assembled.profileSelection, APP_DEFAULT_PROFILE).names.join(",");

/** `-2025-01-31`, `-20250131`, `-001`, `@sha256:…`: the one grammar of a version in a model's name (decision 67). */
const PINNED_NAME = /(-\d{4}-\d{2}-\d{2}|-\d{8}|-\d{3}|@sha256:[0-9a-f]+)$/;

/** How firmly a model is named: an explicit snapshot or a versioned name is pinned, any other name is an alias. */
export const snapshotKindOf = (model: string, modelSnapshot: string | undefined): SnapshotKind =>
  modelSnapshot !== undefined || PINNED_NAME.test(model)
    ? SnapshotKind.Pinned
    : SnapshotKind.UnversionedAlias;

export interface ModelUse {
  readonly model: string;
  readonly modelProvider?: string | undefined;
  readonly modelSnapshot?: string | undefined;
  readonly parameters: Readonly<Record<string, unknown>>;
}

/** What `resolveSettings` returns of a model's identity and account: not a generation parameter. */
const OWN_KEYS = new Set(["model", "modelProvider", "price", "unpriced"]);

/** A model use's identity: no endpoint (it lives in the runtime configuration, decision 74). */
export function modelOf(use: ModelUse): ManifestModel {
  const snapshot = use.modelSnapshot === undefined ? {} : { modelSnapshot: use.modelSnapshot };
  const generationParameters = plainDataOf(use.parameters) as Record<string, unknown>;
  const provider = use.modelProvider ?? "default";
  return {
    provider,
    model: use.model,
    ...snapshot,
    snapshotKind: snapshotKindOf(use.model, use.modelSnapshot),
    generationParameters,
    fallbackChain: [],
    modelIdentityDigest: modelIdentityDigest({
      provider,
      model: use.model,
      ...snapshot,
      generationParameters,
    }),
  };
}

type Settings = Parameters<typeof resolveSettings>[0];

/** The settings of a chat model as they run: its own over the workflow's defaults, without the identity keys. */
export function chatUse(
  settings: Settings & { modelSnapshot?: string },
  workflow: AssembledWorkflow,
): ModelUse {
  const resolved = resolveSettings(settings, workflow.config.defaults.models);
  // the temperature its provider sends: an unset one is its default, or absent where none is sent (Azure)
  const temperature = sentTemperatureOf(resolved, workflow.modelProviders);
  const parameters = Object.fromEntries(
    Object.entries({ ...resolved, temperature }).filter(
      // an unset temperature is absent where none is sent; nothing else here is ever undefined
      ([key, value]) => !OWN_KEYS.has(key) && value !== undefined,
    ),
  );
  return {
    model: resolved.model,
    modelProvider: resolved.modelProvider,
    modelSnapshot: settings.modelSnapshot,
    parameters,
  };
}

export type Slot = [string, ModelUse];

/** The models of the workflow's own config: its agents, judges and compactions. */
function configSlotsOf(workflow: AssembledWorkflow): Slot[] {
  const { agents, judges, memories } = workflow.config;
  const name = workflow.config.name;
  return [
    ...Object.entries(agents).map(([agent, settings]): Slot => [
      `${name}/agent:${agent}`,
      chatUse(settings, workflow),
    ]),
    ...Object.entries(judges ?? {}).map(([judge, settings]): Slot => [
      `${name}/judge:${judge}`,
      chatUse(settings, workflow),
    ]),
    ...Object.entries(memories ?? {}).flatMap(([memory, one]): Slot[] =>
      one.model === undefined ? [] : [[`${name}/memory:${memory}`, chatUse(one.model, workflow)]],
    ),
  ];
}

/** The models the flow names: its routers, arbiters and knowledge-base rerankers. */
function flowSlotsOf(workflow: AssembledWorkflow): Slot[] {
  const name = workflow.config.name;
  const use = (one: { model: string; modelProvider?: string | undefined }): ModelUse =>
    chatUse({ model: one.model, modelProvider: one.modelProvider }, workflow);
  return [
    ...workflow.routers.map((one): Slot => [`${name}/router:${one.name}`, use(one)]),
    ...(workflow.arbiters ?? []).map((one): Slot => [`${name}/arbiter:${one.name}`, use(one)]),
    ...(workflow.rerankers ?? []).map((one): Slot => [`${name}/reranker:${one.name}`, use(one)]),
  ];
}

/** The model slots of one workflow, by slot key (`<workflow>/<kind>:<name>`). */
export const modelSlotsOf = (workflow: AssembledWorkflow): Slot[] => [
  ...configSlotsOf(workflow),
  ...flowSlotsOf(workflow),
  ...embeddingSlotsOf(workflow),
];

/** The text a prompt input is, `""` for one that is not text. */
const textOf = (input: unknown): string => promptTextOf(input) ?? "";

/** The prompt slots of one workflow: what each model reads, with its variables resolved. */
export function promptSlotsOf(workflow: AssembledWorkflow): [string, ManifestPrompt][] {
  const name = workflow.config.name;
  const slots: [string, ManifestPrompt][] = [];
  for (const [agent, input] of Object.entries(workflow.prompts))
    slots.push([`${name}/agent:${agent}`, { renderedPromptDigest: sha256Hex(textOf(input)) }]);
  for (const router of workflow.routers)
    slots.push([
      `${name}/router:${router.name}`,
      {
        renderedPromptDigest: canonicalDigest({
          instructions: textOf(router.instructions),
          routes: router.routes.map(({ option, condition }) => ({
            option,
            condition: textOf(condition),
          })),
        }),
      },
    ]);
  // the words a tool declares for its model (#1527): its description and parameters as read
  for (const facts of toolPromptFactsOf(workflow.graph))
    slots.push([
      `${name}/tool:${facts.tool}`,
      {
        renderedPromptDigest: canonicalDigest({
          description: facts.description,
          parameters: facts.parameters,
        }),
      },
    ]);
  for (const arbiter of workflow.arbiters ?? [])
    slots.push([
      `${name}/arbiter:${arbiter.name}`,
      { renderedPromptDigest: sha256Hex(arbiter.prompt) },
    ]);
  return slots;
}

/** The operational values `configHash` leaves out of a workflow, as data. */
export function operationalOf(workflow: AssembledWorkflow): unknown {
  const { defaults, agents } = workflow.config;
  const limits = withoutKey(
    withoutKey(withoutKey(describedLimitsOf(workflow), "worstCases"), "bounds"),
    "steps",
  );
  return {
    name: workflow.config.name,
    limits,
    tools: defaults.tools ?? null,
    agents: Object.fromEntries(
      Object.entries(agents).map(([agent, one]) => [
        agent,
        { maxToolCalls: one.maxToolCalls ?? null, maxRetries: one.maxRetries ?? null },
      ]),
    ),
  };
}

/** The model providers' driver settings (endpoint, timeout, policies, fallback, cost), by provider name. */
export function providersOf(assembled: AssembledApplication): Record<string, unknown> {
  const listed = assembled.providers.filter(isModelProviderClass);
  const named = assembled.workflows.flatMap((workflow) => workflow.modelProviders);
  return Object.fromEntries(
    [...new Set([...listed, ...named])].map((cls) => {
      const options = modelProviderOf(cls);
      return [options.name, plainDataOf(options)];
    }),
  );
}

/** The digest of everything a run reads that `configHash` strips (decisions 28 and 39). */
export function runtimeConfigHashOf(assembled: AssembledApplication): string {
  const application = withoutKey(describedApplicationOf(assembled), "warnings");
  return canonicalDigest({
    application: plainDataOf(application),
    providers: providersOf(assembled),
    workflows: assembled.workflows.map(operationalOf),
  });
}

/** What the active profile resolves to: the entry of `profiles` in the manifest. */
export function profileManifestOf(assembled: AssembledApplication): ProfileManifest {
  const children = childSourcesIn(assembled.workflows);
  const slots = <T>(of: (workflow: AssembledWorkflow) => [string, T][]): Record<string, T> =>
    Object.fromEntries(assembled.workflows.flatMap(of));
  return {
    workflows: Object.fromEntries(
      assembled.workflows.map((workflow) => [
        workflow.config.name,
        versionOf(configSnapshot(workflow, children)),
      ]),
    ),
    runtimeConfigHash: runtimeConfigHashOf(assembled),
    models: Object.fromEntries(
      Object.entries(slots(modelSlotsOf)).map(([key, use]) => [key, modelOf(use)]),
    ),
    prompts: slots(promptSlotsOf),
  };
}
