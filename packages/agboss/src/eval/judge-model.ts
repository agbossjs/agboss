import type { Class } from "../components/injection.js";
import type { JudgeRecord } from "../components/judge-decorators.js";
import {
  DEFAULT_MODEL_ALIAS,
  modelNamedBy,
  overlaidProvider,
  type ModelCascade,
} from "../models/model-cascade.js";
import { modelProviderOf } from "../models/model-provider.decorator.js";

/** What an evaluation reads of the cascade for a judge: the application's provider, and the model names the profiles give providers. */
export type JudgeLevels = Pick<ModelCascade, "application" | "providerOverlays">;

/** The model a judge is asked on, as its provider's vendor names it, and that provider by `name`. */
export interface JudgeModel {
  readonly model: string;
  readonly modelProvider?: string;
}

/** What says which model a judge is asked on, besides the judge. */
export interface JudgeModelSources {
  /** The judge's entry in the workflow's config, resolved at assembly; none for a judge only a suite names. */
  readonly profiled:
    { readonly model: string; readonly modelProvider?: string | undefined } | undefined;
  readonly suiteProvider: Class | undefined;
  readonly levels: JudgeLevels | undefined;
}

/** The vendor's name for the model a judge declares: its role as `cls` names it, a profile's names over the provider's. */
function declaredModelOf(
  model: string | undefined,
  cls: Class | undefined,
  overlays: JudgeLevels["providerOverlays"],
): string {
  if (cls === undefined) return model ?? DEFAULT_MODEL_ALIAS;
  const options = modelProviderOf(cls);
  const named = modelNamedBy(overlaidProvider(options, overlays?.[options.name]), model);
  return named ?? DEFAULT_MODEL_ALIAS;
}

/**
 * The model of an evaluation's judge: its entry in the workflow's config, else the role or name it declares as its
 * own provider names it, the suite's or the application's (a profile's names over the provider's). The one place
 * that says it: every reader takes it from here.
 */
export function judgeModelOf(
  judge: Pick<JudgeRecord, "model" | "modelProvider">,
  { profiled, suiteProvider, levels }: JudgeModelSources,
): JudgeModel {
  const { application, providerOverlays } = levels ?? {};
  const cls = judge.modelProvider ?? suiteProvider ?? application;
  const model = profiled?.model ?? declaredModelOf(judge.model, cls, providerOverlays);
  const own = cls === undefined ? undefined : modelProviderOf(cls).name;
  const modelProvider = profiled?.modelProvider ?? own;
  return { model, ...(modelProvider === undefined ? {} : { modelProvider }) };
}
