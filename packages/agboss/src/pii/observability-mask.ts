import { isWalkable, likeOriginal } from "../dto/plain.js";
import { displayMask, maskedDtoValue } from "../dto/redact.js";
import { observerScopeOf, shownOf } from "./observed-value.js";
import { parsedJson } from "./parsed-json.js";

export { NO_OBSERVABILITY_MASK } from "./no-observability-mask.js";
import type { DtoClass } from "../dto/types.js";
import { kindPlaceholder } from "./replacement.js";
import type { PiiPolicySet, SensitiveValue } from "./policy-set.js";
import type { Milliseconds } from "../units/index.js";
import { PiiError } from "../core/error-families/limit-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { detectorTimeoutOf, MASK_FAILED, SYSTEM_CLOCK } from "./detector-timeout.js";
import { isCustomPolicy } from "./pii-policy.decorator.js";
import { DetectionMode } from "./runtime-policy.js";
import { mappedStrings, mappedStringsAsync } from "./strings.js";
import { BaseMessage } from "../langchain-adapter/messages.js";
import { maskedMessageOf } from "./message-mask.js";

/**
 * The observability boundary (#120 S38, AC7): logs, traces, observer events and `result.record`
 * masked with the application's and the workflow's policies — whatever an agent excludes — never
 * with a model (no call outside a step). A block rule shows its value as `<kind>` and fails
 * nothing. In a trace of the graph's state the execution's own PII channels are masked too: the
 * token map's values, the sensitive values and the context fields marked `sensitive`.
 */
export interface ObservabilityMask {
  /** A JSON-like value (an event, the record), every string masked; class instances kept. */
  value(value: unknown): Promise<unknown>;
  /**
   * `value`, but it rejects when the walk gave up on a string (a detector that threw or ran past its deadline, #1685):
   * for a caller that fails a whole entry (the log, #1610) instead of showing `MASK_FAILED` leaves. Absent = `value` cannot fail.
   */
  valueOrThrow?(value: unknown): Promise<unknown>;
  /** One line of the log, at once. */
  text(text: string): string;
  /** A trace attribute: JSON text masked as its value, any other text as text. */
  traceData(data: unknown): Promise<unknown>;
  /**
   * Whether `valueNow` masks everything `value` does (#1610): no project detector among the policies,
   * whose answer may come later than the call. Absent = not known: the log takes the async path.
   */
  readonly isSyncOnly?: boolean;
  /** A JSON-like value masked at once, as `value` is when `isSyncOnly` (the log's fast path). */
  valueNow?(value: unknown): unknown;
  /** The longest a project's detector may take for one log entry (#1610); absent = the default. */
  readonly detectorTimeout?: Milliseconds;
  /**
   * The longest match any project detector among the policies can give (`maxMatchLength`), when every one of them declares it;
   * absent when one does not (its matches are unbounded) or none is a project's. The execution stream keeps that much of
   * the newest text back (at least `LOOKAHEAD`); with none declared it holds an attempt's text until its end.
   */
  readonly maxMatchLength?: number;
  /** No policy and no sensitive value masks anything (#1613): the execution stream forwards text as it comes. Absent = not known. */
  readonly isEmpty?: boolean;
}

/** The context classes whose `sensitive` fields a trace of the state masks. */
export interface ObservedContexts {
  readonly tenantContext: abstract new () => unknown;
  readonly executionContext: abstract new () => unknown;
}

const isPlain = (value: unknown): value is Readonly<Record<string, unknown>> => isWalkable(value);

const hiddenTokens = (tokens: unknown): unknown =>
  isPlain(tokens)
    ? Object.fromEntries(
        Object.keys(tokens).map((token) => [
          token,
          kindPlaceholder(token.slice(1, token.indexOf(":"))),
        ]),
      )
    : tokens;

const hiddenValue = (item: unknown): unknown => {
  if (!isPlain(item)) return item;
  const { label } = item as Partial<SensitiveValue>;
  return { ...item, value: kindPlaceholder(label ?? "sensitive") };
};

const hiddenValues = (values: unknown): unknown =>
  Array.isArray(values) ? values.map(hiddenValue) : values;

function hiddenContexts(contexts: unknown, classes: ObservedContexts | undefined): unknown {
  if (classes === undefined || !isPlain(contexts)) return contexts;
  return {
    ...contexts,
    tenant: maskedDtoValue(classes.tenantContext as DtoClass, contexts.tenant, displayMask),
    execution: maskedDtoValue(
      classes.executionContext as DtoClass,
      contexts.execution,
      displayMask,
    ),
  };
}

/** An execution's key of field tokens as a trace shows it (#334): never the key. */
const HIDDEN_KEY = "***";

/** The execution's PII channels of a state hidden, wherever a state shows up in a trace. */
function withHiddenChannels(value: unknown, classes: ObservedContexts | undefined): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => withHiddenChannels(item, classes));
  if (!isPlain(value)) return value;
  return likeOriginal(
    value,
    Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (key === "piiTokens") return [key, hiddenTokens(item)];
        if (key === "piiValues") return [key, hiddenValues(item)];
        if (key === "piiKey") return [key, typeof item === "string" ? HIDDEN_KEY : item];
        if (key === "contexts") return [key, hiddenContexts(item, classes)];
        return [key, withHiddenChannels(item, classes)];
      }),
    ),
  );
}

/**
 * The messages inside an event (a model call's `rawPayload`) are class instances the string walk
 * keeps as they are: each one rebuilt with its content and its calls' arguments masked.
 */
async function withMaskedMessages(
  data: unknown,
  mask: (text: string) => Promise<string>,
): Promise<unknown> {
  if (BaseMessage.isInstance(data)) return maskedMessageOf(data, mask);
  if (Array.isArray(data)) {
    const items: unknown[] = [];
    for (const item of data as readonly unknown[]) items.push(await withMaskedMessages(item, mask));
    return items;
  }
  if (!isPlain(data)) return data;
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(data))
    entries.push([key, await withMaskedMessages(item, mask)]);
  return likeOriginal(data, Object.fromEntries(entries));
}

/** A walk's whole budget, in detector timeouts: a record of many strings under a slow detector is bounded, never open-ended. */
export const WALK_BUDGET_TIMEOUTS = 24;

/**
 * The text mask of one walk over a value (#1685): each string has its own deadline, so a detector that is merely slow
 * (an HTTP call of 20 ms) masks a record of thousands of strings. Once a string passes its deadline, or a detector
 * throws, the detector is taken as stuck: every string still to mask is `MASK_FAILED` at once — the shape of the value
 * stays, no raw text is shown, and a stuck detector costs one deadline, not one per string. The walk has a total budget too
 * (`WALK_BUDGET_TIMEOUTS` timeouts, started with its first bounded string): when it ends, the same happens. What a detector
 * answers later is swallowed. `failed()` counts the strings given up on, for the caller to tell out of band.
 */
function boundedWalk(
  set: PiiPolicySet,
  clock: Clock,
): {
  readonly mask: (item: string) => Promise<string>;
  readonly failed: () => number;
  readonly end: () => void;
} {
  let count = 0;
  let isStuck = false;
  const giveUp = (): string => {
    isStuck = true;
    count += 1;
    return MASK_FAILED;
  };
  // only a project's detector may be slow: formats answer at once
  const isBounded = set.policies.some((policy) => isCustomPolicy(policy.meta));
  const delay = detectorTimeoutOf(set);
  const masked = (item: string): Promise<string> =>
    set.mask(item, {}, DetectionMode.WithoutModel).then((found) => found.masked.text, giveUp);
  const walkTimer = new AbortController();
  let budget: Promise<string> | undefined;
  const overBudget = (): Promise<string> =>
    (budget ??= clock
      .sleep((delay * WALK_BUDGET_TIMEOUTS) as Milliseconds, walkTimer.signal)
      .then(() => (walkTimer.signal.aborted ? "" : giveUp())));
  const bounded = async (item: string): Promise<string> => {
    const timer = new AbortController();
    const expired = clock
      .sleep(delay, timer.signal)
      .then(() => (timer.signal.aborted ? "" : giveUp()));
    try {
      return await Promise.race([masked(item), expired, overBudget()]);
    } finally {
      timer.abort();
    }
  };
  return {
    mask: (item) => {
      if (item === "") return Promise.resolve(item);
      if (isStuck) {
        count += 1;
        return Promise.resolve(MASK_FAILED);
      }
      return isBounded ? bounded(item) : masked(item);
    },
    failed: () => count,
    end: () => {
      walkTimer.abort();
    },
  };
}

/** The `maxMatchLength` of a set: the largest bound, when every project detector declares one. */
function matchBoundOf(set: PiiPolicySet): { readonly maxMatchLength?: number } {
  const customs = set.policies.flatMap((policy) =>
    isCustomPolicy(policy.meta) ? [policy.meta] : [],
  );
  const bounds = customs.flatMap((meta) =>
    meta.maxMatchLength === undefined ? [] : [meta.maxMatchLength],
  );
  return customs.length === 0 || bounds.length < customs.length
    ? {}
    : { maxMatchLength: Math.max(...bounds) };
}

/** The mask of a workflow's observability: its policies, and the context classes of its application. */
export function observabilityMaskOf(
  set: PiiPolicySet,
  contexts?: ObservedContexts,
  clock: Clock = SYSTEM_CLOCK,
  summaryKey?: Buffer,
  onFailed?: (strings: number) => void,
): ObservabilityMask {
  const scope = observerScopeOf(summaryKey);
  const text = (line: string): string => set.maskNow(line);
  // a file's bytes are never shown, whatever the policies (#899 §0)
  const walked = async (
    data: unknown,
  ): Promise<{ value: unknown; hasFailed: boolean; failed: number }> => {
    const shown = shownOf(data, scope());
    if (set.isEmpty) return { value: shown, hasFailed: false, failed: 0 };
    const walk = boundedWalk(set, clock);
    try {
      const masked = await mappedStringsAsync(
        await withMaskedMessages(shown, walk.mask),
        walk.mask,
      );
      return { value: masked, hasFailed: walk.failed() > 0, failed: walk.failed() };
    } finally {
      walk.end();
    }
  };
  // a caller that shows the placeholder (history, the record, a trace) is told of it: never a silent loss
  const value = async (data: unknown): Promise<unknown> => {
    const { value: masked, failed } = await walked(data);
    if (failed > 0) onFailed?.(failed);
    return masked;
  };
  // the failure is told out of band, never by comparing a string with the placeholder
  const valueOrThrow = async (data: unknown): Promise<unknown> => {
    const { value: masked, hasFailed } = await walked(data);
    if (hasFailed)
      throw new PiiError.DetectionFailed({ message: "the PII mask failed", usage: [] });
    return masked;
  };
  return {
    value,
    valueOrThrow,
    text,
    isSyncOnly: !set.policies.some((policy) => isCustomPolicy(policy.meta)),
    isEmpty: set.isEmpty,
    detectorTimeout: detectorTimeoutOf(set),
    ...matchBoundOf(set),
    valueNow: (data) =>
      set.isEmpty ? shownOf(data, scope()) : mappedStrings(shownOf(data, scope()), text),
    traceData: async (data) => {
      if (typeof data !== "string") return value(withHiddenChannels(data, contexts));
      const json = parsedJson(data);
      if (json === undefined) return value(data);
      return JSON.stringify(await value(withHiddenChannels(json.value, contexts)));
    },
  };
}
