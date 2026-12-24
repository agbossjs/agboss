import type { AssembledApplication } from "../application/assemble.js";
import type { Class } from "../components/injection.js";
import { cascadedSettings } from "../llm/registry.js";
import { hopIdentitiesOf } from "../models/fallback-chain.js";
import { modelProviderOf } from "../models/model-provider.decorator.js";
import { sentTemperatureOf } from "../models/sampling.js";
import { modelIdentityDigest } from "../trust/digests.js";
import type { AssembledWorkflow } from "../workflow.js";
import { embeddingSlotsOf } from "./embedding-slots.js";
import { SnapshotKind, type ManifestModel, type ManifestModelHop } from "./manifest-types.js";
import { plainDataOf } from "./plain-data.js";

/**
 * The model slots of an application as the build manifest seals them (#1461, ADR-0042): every model a profile
 * resolves, by `<workflow>/<kind>:<name>`, with how firmly it is named and the hops its provider falls back to.
 */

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

/** What `cascadedSettings` returns of a model's identity and account: not a generation parameter. */
const OWN_KEYS = new Set(["model", "modelProvider", "price", "unpriced"]);

/**
 * The hops a use falls back to (decision 67), in the order and with the model name the runtime asks each for
 * (`hopIdentitiesOf`): a hop has no `modelSnapshot` of its own, so its name alone says how firmly it is named.
 */
function sealedHopsOf(use: ModelUse, providers: readonly Class[]): readonly ManifestModelHop[] {
  const primary = providers.find((cls) => modelProviderOf(cls).name === use.modelProvider);
  if (primary === undefined) return [];
  return hopIdentitiesOf(primary, use.model).map((hop) => ({
    ...hop,
    snapshotKind: snapshotKindOf(hop.model, undefined),
  }));
}

/** A model use's identity, its fallback hops in it: no endpoint (it lives in the runtime configuration, decision 74). */
export function modelOf(
  use: ModelUse,
  fallbackChain: readonly ManifestModelHop[] = [],
): ManifestModel {
  const snapshot = use.modelSnapshot === undefined ? {} : { modelSnapshot: use.modelSnapshot };
  const generationParameters = plainDataOf(use.parameters) as Record<string, unknown>;
  const provider = use.modelProvider ?? "default";
  return {
    provider,
    model: use.model,
    ...snapshot,
    snapshotKind: snapshotKindOf(use.model, use.modelSnapshot),
    generationParameters,
    fallbackChain,
    modelIdentityDigest: modelIdentityDigest({
      provider,
      model: use.model,
      ...snapshot,
      generationParameters,
      // `snapshotKind` is read off the name: it says nothing the name does not
      fallbackChain: fallbackChain.map((hop) => ({ provider: hop.provider, model: hop.model })),
    }),
  };
}

type Settings = Parameters<typeof cascadedSettings>[0];

/**
 * The settings of a model as they run: its own over the workflow's defaults, without the identity keys. A `maxTokens`
 * set nowhere is absent: a decision model needs none, and assembly refuses a chat model without one (#1462).
 */
export function chatUse(
  settings: Settings & { modelSnapshot?: string },
  workflow: AssembledWorkflow,
): ModelUse {
  const resolved = cascadedSettings(settings, workflow.config.defaults.models);
  // the temperature its provider sends: an unset one is its default, or absent where none is sent (Azure)
  const temperature = sentTemperatureOf(resolved, workflow.modelProviders);
  const parameters = Object.fromEntries(
    Object.entries({ ...resolved, temperature }).filter(
      // an unset temperature is absent where none is sent, an unset maxTokens where none is needed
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

/**
 * The models of one workflow as the manifest seals them. An embedding model has no hops: another model's
 * vectors would not match the index, so the runtime never falls back for one.
 */
const sealedModelsOf = (workflow: AssembledWorkflow): [string, ManifestModel][] => [
  ...[...configSlotsOf(workflow), ...flowSlotsOf(workflow)].map(
    ([key, use]): [string, ManifestModel] => [
      key,
      modelOf(use, sealedHopsOf(use, workflow.modelProviders)),
    ],
  ),
  ...embeddingSlotsOf(workflow).map(([key, use]): [string, ManifestModel] => [key, modelOf(use)]),
];

/** Every model slot the active profile resolves, as sealed: what the manifest holds and the gate's pinning rule reads. */
export const manifestModelsOf = (
  assembled: Pick<AssembledApplication, "workflows">,
): Readonly<Record<string, ManifestModel>> =>
  Object.fromEntries(assembled.workflows.flatMap(sealedModelsOf));
