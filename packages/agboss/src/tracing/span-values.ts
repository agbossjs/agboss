import { summarisedForObservers } from "../dto/summary.js";
import { currentShadowRun } from "../experiments/shadow-run.js";
import type { AttributeValue } from "@opentelemetry/api";
import { MASK_FAILED } from "./app-trace.js";
import type { HideOwn } from "../pii/known-records.js";
import type { TraceMask } from "./types.js";
import { chainNamesOf } from "./workflow-chain.js";

/** What a span carries beyond what its start names: texts (and lists of texts) a run produced. */
export type SpanTexts = Readonly<Record<string, string | readonly string[]>>;

async function maskedText(
  text: string,
  masks: readonly TraceMask[],
  known: HideOwn,
): Promise<string> {
  try {
    // the sensitive fields first (#1763), then the values the run holds: the policies' masks read what is left, and may
    // rewrite a field's name
    let shown: unknown = known(
      masks.reduce<unknown>((left, { rules }) => rules?.named(left) ?? left, text),
    );
    for (const mask of masks) shown = await mask.traceData(shown);
    return typeof shown === "string" ? shown : MASK_FAILED;
  } catch {
    return MASK_FAILED;
  }
}

/** A text, or each text of a list, through every mask: a list is masked item by item. */
async function maskedValue(
  value: string | readonly string[],
  masks: readonly TraceMask[],
  known: HideOwn,
): Promise<string | string[]> {
  if (typeof value === "string") return maskedText(value, masks, known);
  const shown: string[] = [];
  for (const item of value) shown.push(await maskedText(item, masks, known));
  return shown;
}

/**
 * `values` with every text masked — the only way a run's value gets onto a span: a mask that throws
 * or answers with anything but text leaves `MASK_FAILED`, never the value. `known` hides the `sensitive` values its run holds.
 */
export async function maskedAttributes(
  values: SpanTexts,
  masks: readonly TraceMask[],
  known: HideOwn,
): Promise<Record<string, AttributeValue>> {
  const shown: Record<string, AttributeValue> = {};
  for (const [key, value] of Object.entries(values))
    shown[key] = await maskedValue(value, masks, known);
  return shown;
}

/** A span carries no digest of a heavy field (its masks hold no key): its kind, count and bytes only. */
const NO_DIGEST = { key: undefined, tenantId: "" } as const;

/** A value as the text a backend shows; one that cannot be written shows as such, never as itself. */
export function textOf(value: unknown): string {
  if (typeof value === "string") return value;
  try {
    // `JSON.stringify(undefined)` is undefined at run time, whatever its type says
    // a hydrated DTO of the run shows its heavy fields as their summary (#1689): the text is written from the copy
    const written: unknown = JSON.stringify(summarisedForObservers(value, NO_DIGEST));
    return typeof written === "string" ? written : "";
  } catch {
    return "[unserializable]";
  }
}

/** The usage a model's answer reports, when it does: token counts are numbers, not data. */
export function usageOf(output: unknown): Record<string, number> {
  const generations = (output as { generations?: unknown } | null)?.generations;
  const group: unknown = Array.isArray(generations) ? generations[0] : undefined;
  const first: unknown = Array.isArray(group) ? group[0] : undefined;
  const usage = (first as { message?: { usage_metadata?: Record<string, unknown> } } | undefined)
    ?.message?.usage_metadata;
  const attributes: Record<string, number> = {};
  if (typeof usage?.input_tokens === "number")
    attributes["gen_ai.usage.input_tokens"] = usage.input_tokens;
  if (typeof usage?.output_tokens === "number")
    attributes["gen_ai.usage.output_tokens"] = usage.output_tokens;
  return attributes;
}

/** A run's name when LangChain gave none: the last part of its serialized id (a class name). */
export function serializedName(serialized: unknown): string {
  const id = (serialized as { id?: unknown } | null)?.id;
  const last: unknown = Array.isArray(id) ? id[id.length - 1] : undefined;
  return typeof last === "string" ? last : "run";
}

/** The model a call asked for: LangChain's own metadata first, then the call's invocation params. */
export function modelOf(
  extra: Record<string, unknown> | undefined,
  metadata: Record<string, unknown> | undefined,
): string | undefined {
  const named = metadata?.ls_model_name;
  if (typeof named === "string") return named;
  const invocation = extra?.invocation_params as
    { model?: unknown; model_name?: unknown } | undefined;
  const model = invocation?.model ?? invocation?.model_name;
  return typeof model === "string" ? model : undefined;
}

/** The workflows a step's spans are masked by: its chain (#1150), else its own workflow's name. */
export function chainOf(metadata: Readonly<Record<string, unknown>> | undefined): {
  readonly workflow: string | undefined;
  readonly chain: readonly string[] | undefined;
} {
  const named = typeof metadata?.workflowName === "string" ? metadata.workflowName : undefined;
  const chain =
    chainNamesOf(metadata?.workflowChain) ?? (named === undefined ? undefined : [named]);
  return { workflow: named, chain };
}

/** What the first span of a shadow's run says (#1665): it is one, and of which experiment and variant. */
function shadowTexts(): Readonly<Record<string, string>> {
  const shadow = currentShadowRun();
  if (shadow === undefined) return {};
  return {
    "agboss.is_shadow": "true",
    "agboss.experiment.id": shadow.experimentId,
    "agboss.experiment.variant": shadow.variantId,
  };
}

/** The texts a span starts with: the run's input, its model, tags and metadata, then its trace fields. */
export function startTexts(
  start: {
    readonly input: unknown;
    readonly metadata: Readonly<Record<string, unknown>> | undefined;
    readonly tags: readonly string[] | undefined;
    readonly model?: string | undefined;
  },
  trace:
    { readonly threadId: string; readonly tenantId: string; readonly runId: string } | undefined,
): SpanTexts {
  const texts: Record<string, string | readonly string[]> = { "input.value": textOf(start.input) };
  if (start.model !== undefined) texts["gen_ai.request.model"] = start.model;
  if (start.tags !== undefined && start.tags.length > 0) texts["tag.tags"] = start.tags;
  for (const [key, value] of Object.entries(start.metadata ?? {}))
    texts[`agboss.metadata.${key}`] = textOf(value);
  // the trace's own fields go on the first span of the run: its session is the thread
  if (trace !== undefined) {
    texts["session.id"] = trace.threadId;
    texts["agboss.tenant.id"] = trace.tenantId;
    texts["agboss.run.id"] = trace.runId;
    Object.assign(texts, shadowTexts());
  }
  return texts;
}
