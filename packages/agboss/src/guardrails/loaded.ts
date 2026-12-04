import type { Milliseconds } from "../units/index.js";
import type { Class } from "../components/injection.js";
import type { GuardrailSide } from "../components/policy-decorators.js";

/**
 * A guardrail as assembled (#120, #383): decided by its model — its question read, its model
 * resolved — or by its class's `check(text)`. Small and import-light: model resolution and the
 * versions read it.
 */

/** What every assembled guardrail has. */
export interface LoadedGuardrailBase {
  readonly type: Class;
  readonly name: string;
  readonly description?: string;
  readonly side: GuardrailSide;
  /** Its fixed refusal; absent → the class's `refusal()`. */
  readonly refusal?: string;
}

/** One guardrail ready to ask its model. */
export interface LoadedModelGuardrail extends LoadedGuardrailBase {
  readonly kind: "model";
  /** Its question, read and rendered: yes blocks. */
  readonly prompt: string;
  readonly threshold: number;
  /** Its own model, else `defaults.guardrail.model`, else its provider's default (#1313). */
  readonly model: string;
  /** The `name` of the `@ModelProvider` the cascade resolved it to (#1313). */
  readonly modelProvider?: string;
  /** The provider has no `cost`: its calls are `CostSource.Unpriced` (#1313). */
  readonly unpriced?: true;
  /** Whether `model` is its own (else the default's). */
  readonly isOwnModel: boolean;
}

/** One guardrail its class decides (#383): `check(text)` on the container's instance. */
export interface LoadedCodeGuardrail extends LoadedGuardrailBase {
  readonly kind: "code";
  /** Its own `timeout` for `check`, over the cascade's (#1462). */
  readonly timeout?: Milliseconds;
}

/** One assembled guardrail: decided by its model or by its class. */
export type LoadedGuardrail = LoadedModelGuardrail | LoadedCodeGuardrail;

/** Whether an assembled guardrail asks a model. */
export const isModelGuardrail = (guardrail: LoadedGuardrail): guardrail is LoadedModelGuardrail =>
  guardrail.kind === "model";

/** The guardrails of a workflow that ask a model (their models are resolved and checked). */
export const modelGuardrailsOf = (
  assembled: { readonly guardrails: readonly LoadedGuardrail[] } | undefined,
): readonly LoadedModelGuardrail[] => (assembled?.guardrails ?? []).filter(isModelGuardrail);
