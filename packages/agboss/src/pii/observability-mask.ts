import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import { isWalkable, likeOriginal } from "../dto/plain.js";
import { displayMask, maskedDtoValue } from "../dto/redact.js";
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

const parsedJson = (text: string): { readonly value: unknown } | undefined => {
  try {
    return { value: JSON.parse(text) as unknown };
  } catch {
    return undefined;
  }
};

/**
 * The text mask of one walk over a value (#1685): one deadline for the whole walk, not one per string. Once it
 * passes, or a detector throws, every string still to mask is `MASK_FAILED` at once — the shape of the value
 * stays, no raw text is shown — and what the stuck detector answers later is swallowed.
 */
function boundedWalk(
  set: PiiPolicySet,
  clock: Clock,
): {
  readonly mask: (item: string) => Promise<string>;
  readonly end: () => void;
  readonly hasFailed: () => boolean;
} {
  const stop = new AbortController();
  let isFailed = false;
  let fail = (): void => undefined;
  const expired = new Promise<string>((resolve) => {
    fail = () => {
      isFailed = true;
      resolve(MASK_FAILED);
    };
  });
  // only a project's detector may be slow: formats answer at once
  const isBounded = set.policies.some((policy) => isCustomPolicy(policy.meta));
  if (isBounded)
    void clock.sleep(detectorTimeoutOf(set), stop.signal).then(() => {
      if (!stop.signal.aborted) fail();
    });
  const masked = (item: string): Promise<string> =>
    set.mask(item, {}, DetectionMode.WithoutModel).then(
      (found) => found.masked.text,
      () => {
        fail();
        return MASK_FAILED;
      },
    );
  return {
    mask: (item) => {
      if (item === "") return Promise.resolve(item);
      if (isFailed) return Promise.resolve(MASK_FAILED);
      return isBounded ? Promise.race([masked(item), expired]) : masked(item);
    },
    end: () => {
      stop.abort();
    },
    hasFailed: () => isFailed,
  };
}

/** The mask of a workflow's observability: its policies, and the context classes of its application. */
export function observabilityMaskOf(
  set: PiiPolicySet,
  contexts?: ObservedContexts,
  clock: Clock = SYSTEM_CLOCK,
): ObservabilityMask {
  const text = (line: string): string => set.maskNow(line);
  // a file's bytes are never shown, whatever the policies (#899 §0)
  const walked = async (data: unknown): Promise<{ value: unknown; hasFailed: boolean }> => {
    const shown = redactedFilesIn(data);
    if (set.isEmpty) return { value: shown, hasFailed: false };
    const walk = boundedWalk(set, clock);
    try {
      const masked = await mappedStringsAsync(
        await withMaskedMessages(shown, walk.mask),
        walk.mask,
      );
      return { value: masked, hasFailed: walk.hasFailed() };
    } finally {
      walk.end();
    }
  };
  const value = async (data: unknown): Promise<unknown> => (await walked(data)).value;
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
    valueNow: (data) => {
      const shown = redactedFilesIn(data);
      return set.isEmpty ? shown : mappedStrings(shown, text);
    },
    traceData: async (data) => {
      if (typeof data !== "string") return value(withHiddenChannels(data, contexts));
      const json = parsedJson(data);
      if (json === undefined) return value(data);
      return JSON.stringify(await value(withHiddenChannels(json.value, contexts)));
    },
  };
}

/** A trace attribute's JSON text with its files shown as `redactedFileOf` shows them; unchanged when it holds none. */
function filesShownInText(text: string): string {
  const json = parsedJson(text);
  if (json === undefined) return text;
  const shown = JSON.stringify(redactedFilesIn(json.value));
  return shown === JSON.stringify(json.value) ? text : shown;
}

/**
 * A mask that keeps everything but a file's bytes (a workflow without policies and without an
 * application): those are never shown (#899 §0).
 */
export const NO_OBSERVABILITY_MASK: ObservabilityMask = {
  value: (data) => Promise.resolve(redactedFilesIn(data)),
  text: (line) => line,
  isSyncOnly: true,
  valueNow: (data) => redactedFilesIn(data),
  traceData: (data) =>
    Promise.resolve(typeof data === "string" ? filesShownInText(data) : redactedFilesIn(data)),
};
