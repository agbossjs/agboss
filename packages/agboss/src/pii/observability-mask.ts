import { isWalkable, likeOriginal } from "../dto/plain.js";
import { displayMask, maskedDtoValue } from "../dto/redact.js";
import { observerReading, Reading, type ObserverReading } from "../dto/observer-reading.js";
import { observerScopeOf, shownOf, storedOf } from "./observed-value.js";
import { parsedJson } from "./parsed-json.js";

export { NO_OBSERVABILITY_MASK } from "./no-observability-mask.js";
import type { DtoClass } from "../dto/types.js";
import { kindPlaceholder } from "./replacement.js";
import type { PiiPolicySet, SensitiveValue } from "./policy-set.js";
import type { Milliseconds } from "../units/index.js";
import { PiiError } from "../core/error-families/limit-errors.js";
import type { Clock } from "../infrastructure/clock.js";
import { boundedWalk } from "./bounded-walk.js";
import { openAtOf } from "./detectors/open-values.js";
import { detectorTimeoutOf, SYSTEM_CLOCK } from "./detector-timeout.js";
import { matchBoundOf } from "./match-bound.js";
import { isCustomPolicy } from "./pii-policy.decorator.js";
import { NO_SHAPES, type SensitiveShapes } from "./sensitive-shapes.js";
import { ObservedWalk, walkedLater, walkedNow, type Walk } from "./observed-walk.js";

/**
 * The observability boundary (#120 S38, AC7): logs, traces, observer events and `result.record`
 * masked with the application's and the workflow's policies — whatever an agent excludes — never
 * with a model (no call outside a step). A block rule shows its value as `<kind>` and fails
 * nothing. In a trace of the graph's state the execution's own PII channels are masked too: the
 * token map's values, the sensitive values and the context fields marked `sensitive`.
 */
export interface ObservabilityMask {
  /** A value (an event, the record) with every text in it masked, keys and class instances included; its shape stays (`ObservedWalk`). */
  value(value: unknown): Promise<unknown>;
  /**
   * `value` for what a run reads back (an outbound call's request and result, #508): the policies mask it, and a field a DTO marks
   * `sensitive` keeps its value — a replay must get the number the call answered, not a placeholder. Absent = `value`.
   */
  stored?(value: unknown): Promise<unknown>;
  /**
   * `value`, but it rejects when the walk gave up on a string (a detector that threw or ran past its deadline, #1685):
   * for a caller that fails a whole entry (the log, #1610) instead of showing `MASK_FAILED` leaves. Absent = `value` cannot fail.
   */
  valueOrThrow?(value: unknown): Promise<unknown>;
  /** One line of the log, at once: `MASK_FAILED` when a project's detector cannot answer at once. */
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
  /**
   * Where a value may begin that `text` ends inside and the formats and known values cannot tell yet, else the text's length
   * (`openAtOf`): the execution stream makes no cut after it. Absent = none is known.
   */
  openAt?(text: string): number;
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
function withHiddenChannels(
  value: unknown,
  classes: ObservedContexts | undefined,
  reading = new Reading(),
): unknown {
  if (typeof value !== "object" || value === null) return value;
  return reading.of(value, () =>
    channelsHidden(value, classes, (item) => withHiddenChannels(item, classes, reading)),
  );
}

function channelsHidden(
  value: object,
  classes: ObservedContexts | undefined,
  each: (item: unknown) => unknown,
): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => each(item));
  if (!isPlain(value)) return value;
  return likeOriginal(
    value,
    Object.fromEntries(
      Object.entries(value).map(([key, item]) => {
        if (key === "piiTokens") return [key, hiddenTokens(item)];
        if (key === "piiValues") return [key, hiddenValues(item)];
        if (key === "piiKey") return [key, typeof item === "string" ? HIDDEN_KEY : item];
        if (key === "contexts") return [key, hiddenContexts(item, classes)];
        return [key, each(item)];
      }),
    ),
  );
}

/** What a walk made of a value, and how many strings it gave up on. */
interface Walked {
  readonly value: unknown;
  readonly failed: number;
}

/** Every text of a value's walk through the policies of `set`, under the bounds of one walk. */
async function walkedOf(set: PiiPolicySet, clock: Clock, texts: Walk): Promise<Walked> {
  const walk = boundedWalk(set, clock);
  try {
    return { value: await walkedLater(texts, walk.mask), failed: walk.failed() };
  } finally {
    walk.end();
  }
}

/** How a value is read: what is shown of it before the policies, and the walk that asks them. */
interface ValueReads {
  readonly set: PiiPolicySet;
  readonly clock: Clock;
  readonly onFailed: ((strings: number) => void) | undefined;
  readonly shown: (data: unknown) => unknown;
  readonly textsOf: (data: unknown) => Walk;
}

function readsOf({
  set,
  clock,
  onFailed,
  shown,
  textsOf,
}: ValueReads): Required<Pick<ObservabilityMask, "value" | "valueOrThrow">> {
  const walked = async (data: unknown): Promise<Walked> =>
    set.isEmpty ? { value: shown(data), failed: 0 } : walkedOf(set, clock, textsOf(data));
  return {
    // a caller that shows the placeholder (history, the record, a trace) is told of it: never a silent loss
    value: async (data) => {
      const { value: masked, failed } = await walked(data);
      if (failed > 0) onFailed?.(failed);
      return masked;
    },
    // the failure is told out of band, never by comparing a string with the placeholder
    valueOrThrow: async (data) => {
      const { value: masked, failed } = await walked(data);
      if (failed > 0)
        throw new PiiError.DetectionFailed({ message: "the PII mask failed", usage: [] });
      return masked;
    },
  };
}

/** The mask of a workflow's observability: its policies, and the context classes of its application. */
export function observabilityMaskOf(
  set: PiiPolicySet,
  contexts?: ObservedContexts,
  clock: Clock = SYSTEM_CLOCK,
  summaryKey?: Buffer,
  onFailed?: (strings: number) => void,
  shapes: SensitiveShapes = NO_SHAPES,
): ObservabilityMask {
  const scope = observerScopeOf(summaryKey);
  const text = (line: string): string => set.maskNow(line);
  const kinds = new Set(set.policies.flatMap((policy) => [...policy.actions.keys()]));
  // a file's bytes are never shown, whatever the policies (#899 §0)
  const clean = new Set<string>();
  const shown = (data: unknown, reading?: ObserverReading): unknown =>
    shownOf(data, scope(), shapes, reading);
  /** The walk of one value, every step of it one reading of each object. */
  const textsOf = (data: unknown): Walk => {
    const reading = observerReading();
    const called = (tool: string, args: unknown): unknown =>
      shapes.argumentsOf(tool, args, reading.shapes);
    const own = (part: unknown): unknown => shown(part, reading);
    return new ObservedWalk(own, reading.texts, clean, called).value(own(data));
  };
  const kept = (data: unknown, reading?: ObserverReading): unknown =>
    storedOf(data, scope(), reading);
  const keptTextsOf = (data: unknown): Walk => {
    const reading = observerReading();
    const own = (part: unknown): unknown => kept(part, reading);
    return new ObservedWalk(own, reading.texts, clean).value(own(data));
  };
  const { value, valueOrThrow } = readsOf({ set, clock, onFailed, shown, textsOf });
  const stored = { set, clock, onFailed, shown: kept, textsOf: keptTextsOf };
  return {
    value,
    valueOrThrow,
    stored: readsOf(stored).value,
    text,
    isSyncOnly: !set.policies.some((policy) => isCustomPolicy(policy.meta)),
    isEmpty: set.isEmpty,
    detectorTimeout: detectorTimeoutOf(set),
    ...matchBoundOf(set),
    openAt: (line) => openAtOf(line, kinds, set.values),
    valueNow: (data) => (set.isEmpty ? shown(data) : walkedNow(textsOf(data), text)),
    traceData: async (data) => {
      if (typeof data !== "string") return value(withHiddenChannels(data, contexts));
      const json = parsedJson(data);
      if (json === undefined) return value(data);
      return JSON.stringify(await value(withHiddenChannels(json.value, contexts)));
    },
  };
}
