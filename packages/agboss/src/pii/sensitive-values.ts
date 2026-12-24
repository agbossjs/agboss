import { fieldLabelOf, fieldTextOf, hasSensitiveFields } from "../dto/redact.js";
import { fieldsOf } from "../dto/metadata.js";
import type { DtoClass } from "../dto/types.js";
import type { SensitiveValue } from "./policy-set.js";

import type { RuntimeContexts } from "../flow/context/runtime-contexts.js";
import type { ContextFields } from "../flow/context/context-values.js";
/**
 * The identity fields of an execution's contexts marked `sensitive: PiiAction.…` (#120 AC13): their
 * values are masked like a DTO field's wherever they appear — in what a model reads, in logs, traces
 * and events. Only masking actions compile there; a context never holds a secret.
 */

/** A context class with its values, as the execution keeps them. */
export interface ContextLevel {
  readonly type: abstract new () => unknown;
  readonly values: Readonly<Record<string, unknown>>;
}

/** The sensitive values of the given context levels (empty values skipped). */
export function sensitiveValuesOf(levels: readonly ContextLevel[]): SensitiveValue[] {
  return levels.flatMap(({ type, values }) =>
    fieldsOf(type as DtoClass).flatMap((field): SensitiveValue[] => {
      const action = field.settings.sensitive;
      const value = values[field.name];
      if (action === undefined || value === undefined || value === null) return [];
      const text = fieldTextOf(value);
      return text === "" ? [] : [{ value: text, label: fieldLabelOf(field.name), action }];
    }),
  );
}

/** What a PII runtime knows of the application's contexts. */
export interface ContextPii {
  readonly contextValuesOf: (
    values: Readonly<Record<"tenant" | "execution", ContextFields>>,
  ) => readonly SensitiveValue[];
  readonly hasSensitiveContexts: boolean;
}

/**
 * What a PII runtime knows of the application's contexts: the sensitive values of an execution's, and whether
 * either declares a `sensitive` field (#1713) — a context type that is not given declares none.
 */
export const contextPiiOf = (
  contexts: Partial<Pick<RuntimeContexts, "tenantContext" | "executionContext">>,
): ContextPii => {
  const { tenantContext, executionContext } = contexts;
  return {
    contextValuesOf: (values) =>
      sensitiveValuesOf([
        ...(tenantContext === undefined ? [] : [{ type: tenantContext, values: values.tenant }]),
        ...(executionContext === undefined
          ? []
          : [{ type: executionContext, values: values.execution }]),
      ]),
    hasSensitiveContexts:
      (tenantContext !== undefined && hasSensitiveFields(tenantContext)) ||
      (executionContext !== undefined && hasSensitiveFields(executionContext)),
  };
};
