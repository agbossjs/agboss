import { byName } from "../core/order.js";
import type { AssembledReplyInterpreter } from "../channels/discovery.js";
import type { LoadedModelGuardrail } from "../guardrails/loaded.js";
import type { FeatureSet } from "../llm/features/feature-set.js";
import { normalisePromptText } from "../components/prompt-render.js";
import type { AgentsConfigOf } from "../config/types.js";
import type { PiiRuntime } from "../pii/runtime.js";
import { componentModels } from "./operational-config.js";

/**
 * The model reply interpreters' rendered instructions (#1347c), only where there is one: a workflow
 * without a model interpreter keeps its hash.
 */
export const interpreterPrompts = (
  interpreters: readonly AssembledReplyInterpreter[] | undefined,
): { readonly replyInterpreters?: readonly object[] } => {
  const model = (interpreters ?? [])
    .filter((found) => found.model !== undefined)
    .map(({ target, name, instructions }) => ({
      target,
      name,
      prompt: normalisePromptText(instructions),
    }))
    .sort((left, right) => byName(left.target, right.target));
  return model.length === 0 ? {} : { replyInterpreters: model };
};

/**
 * The versions of the workflow's feature sets (#1703) in its prompt version, only where it has one: a
 * changed, added or removed feature is a changed build, a workflow without a set keeps its hash.
 */
export const featureSetPrompts = (
  sets: readonly FeatureSet[] | undefined,
): { readonly featureSets?: readonly string[] } =>
  sets === undefined || sets.length === 0
    ? {}
    : { featureSets: sets.map((set) => set.hash).sort() };

/** The model rerankers' prompts (#1347) in the prompt version, only where one has a prompt. */
export const rerankerPrompts = (
  rerankers: readonly { readonly name: string; readonly prompt?: string }[] | undefined,
): { readonly rerankers?: readonly object[] } => {
  const prompted = (rerankers ?? [])
    .filter((found) => (found.prompt ?? "") !== "")
    .map(({ name, prompt }) => ({ name, prompt: normalisePromptText(prompt ?? "") }))
    .sort((left, right) => byName(left.name, right.name));
  return prompted.length === 0 ? {} : { rerankers: prompted };
};

/** The guardrails' questions (#120) in the prompt version; the key `guards` keeps the versions of workflows without them. */
export const guardrailPrompts = (guardrails: readonly LoadedModelGuardrail[]): object => ({
  guards: guardrails.map(({ name, side, prompt, threshold }) => ({
    name,
    side,
    prompt,
    threshold,
  })),
});

/** The guardrails' models in the model version, only where there is one. */
export const guardrailModels = (guardrails: readonly LoadedModelGuardrail[]): object =>
  guardrails.length === 0
    ? {}
    : { guardrails: guardrails.map(({ name, model }) => ({ name, model })) };

/** The PII policies' detection models in the model version, only where there is one (#1301). */
const piiDetectorModels = (pii: PiiRuntime | undefined): object => {
  const detectors = [...(pii?.detectors ?? [])]
    .map(({ name, model, modelProvider }) => ({
      name,
      model,
      ...(modelProvider === undefined ? {} : { modelProvider }),
    }))
    .sort((left, right) => byName(left.name, right.name));
  return detectors.length === 0 ? {} : { piiDetectors: detectors };
};

/** Models outside agents, routers and arbiters: judges, compactions, guardrails and PII detectors. */
export const extraComponentModels = (
  operational: AgentsConfigOf<string>,
  guardrails: readonly LoadedModelGuardrail[],
  pii: PiiRuntime | undefined,
): object => ({
  ...componentModels(operational),
  ...guardrailModels(guardrails),
  ...piiDetectorModels(pii),
});
