import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import type { LogAttributes, LogAttributeValue } from "../infrastructure/logger.js";
import { MASK_FAILED } from "../pii/detector-timeout.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import type { PiiPolicySet } from "../pii/policy-set.js";
import type { HideOwn } from "../pii/known-records.js";
import { mappedStrings } from "../pii/strings.js";

/**
 * What a log call's text and attributes become before any sink sees them (#1610): JSON-safe data first,
 * then the workflow chain's `@PiiPolicy` masks — the execution's `sensitive` context values, the
 * policies' formats and a project's own detector, a file's bytes shown as their size and hash — and a
 * mask that throws or answers with the wrong shape leaves `MASK_FAILED`, never the raw values.
 */

export { MASK_FAILED };

/** The text and attributes of one call. */
export interface LogPayload {
  readonly message: string;
  readonly attributes?: LogAttributes;
}

/** The deepest an attribute's value is walked: past it, `[too deep]`. */
const MAX_ATTRIBUTE_DEPTH = 32;
const CIRCULAR = "[Circular]";
const TOO_DEEP = "[too deep]";

const isBinary = (value: object): value is ArrayBufferView | ArrayBuffer =>
  value instanceof ArrayBuffer || ArrayBuffer.isView(value);

/** An error as an attribute: its class and message, and its `code` when it has one — never its stack or cause. */
function errorAsAttribute(error: Error): LogAttributeValue {
  const { code } = error as { code?: unknown };
  return {
    name: error.name,
    message: error.message,
    ...(typeof code === "string" || typeof code === "number" ? { code } : {}),
  };
}

/** A value with a JSON form of its own: text, a boolean, `null`, a number (`NaN` and `Infinity` as text), a `bigint` as digits. */
function primitiveOf(value: unknown): LogAttributeValue | undefined {
  if (value === null || typeof value === "string" || typeof value === "boolean") return value;
  if (typeof value === "number") return Number.isFinite(value) ? value : String(value);
  return typeof value === "bigint" ? value.toString() : undefined;
}

/** An object the walk writes as one value: a date, an error, bytes. */
function specialOf(value: object): LogAttributeValue | undefined {
  if (value instanceof Date)
    return Number.isNaN(value.getTime()) ? "Invalid Date" : value.toISOString();
  if (value instanceof Error) return errorAsAttribute(value);
  return isBinary(value) ? `[binary ${String(value.byteLength)} bytes]` : undefined;
}

/** An array or a plain object, each member walked; a cycle and a depth past the bound are cut. */
function containerOf(value: object, seen: readonly object[]): LogAttributeValue {
  if (seen.includes(value)) return CIRCULAR;
  if (seen.length >= MAX_ATTRIBUTE_DEPTH) return TOO_DEEP;
  const path = [...seen, value];
  if (Array.isArray(value))
    return (value as readonly unknown[]).map((item) => attributeValueOf(item, path) ?? null);
  const entries: [string, LogAttributeValue][] = [];
  for (const [key, item] of Object.entries(value)) {
    const normal = attributeValueOf(item, path);
    if (normal !== undefined) entries.push([key, normal]);
  }
  return Object.fromEntries(entries);
}

/**
 * A value as JSON-safe data, deterministically: `Error` → `{ name, message, code? }`, `Date` → ISO
 * text, `bigint` → text, bytes → their size, a cycle → `[Circular]`; what has no JSON form
 * (`undefined`, a function, a symbol) is left out of an object and a `null` in an array.
 */
export function attributeValueOf(
  value: unknown,
  seen: readonly object[] = [],
): LogAttributeValue | undefined {
  if (typeof value !== "object" || value === null) return primitiveOf(value);
  return specialOf(value) ?? containerOf(value, seen);
}

/** The attributes of a call as JSON-safe data; `undefined` when it has none. */
export function attributesOf(raw: unknown): LogAttributes | undefined {
  const normal = attributeValueOf(raw);
  return typeof normal === "object" && normal !== null && !Array.isArray(normal)
    ? (normal as LogAttributes)
    : undefined;
}

/** The payload of a call: its text and its attributes as JSON-safe data; attributes that cannot be read (a getter that throws) leave `MASK_FAILED`. */
export function payloadOf(message: string, raw: unknown): LogPayload {
  try {
    const attributes = attributesOf(raw);
    return { message, ...(attributes === undefined ? {} : { attributes }) };
  } catch {
    return { message: MASK_FAILED, attributes: { maskedError: MASK_FAILED } };
  }
}

/** What hides a step's `sensitive` fields in an entry (#1763): by their names, and the values the step was given. */
export interface LogHides {
  readonly named: HideOwn;
  readonly known: () => HideOwn;
}

/**
 * The payload with the attributes named like a `sensitive` field hidden, then every value the step was given in such a
 * field, in the text, the attributes and their keys; `MASK_FAILED` when that cannot be done.
 */
export function hiddenPayload(payload: LogPayload, hides: LogHides | undefined): LogPayload {
  if (hides === undefined) return payload;
  try {
    const known = hides.known();
    const text = (part: string): string => String(known(part));
    const { message, attributes } = payload;
    if (attributes === undefined) return { message: text(message) };
    const shown = keysMasked(known(hides.named(attributes)), text) as LogAttributes;
    return { message: text(message), attributes: shown };
  } catch {
    return failedPayload(payload);
  }
}

/** The payload of a failed mask: never the raw values. */
export function failedPayload(payload: LogPayload): LogPayload {
  return {
    message: MASK_FAILED,
    ...(payload.attributes === undefined ? {} : { attributes: { maskedError: MASK_FAILED } }),
  };
}

/** The result of a mask, when it has the shape of what was asked. */
function checkedPayload(masked: unknown, asked: LogPayload): LogPayload {
  // a mask's answer that is no object (`null` too) fails the destructuring: the caller's `catch` makes it `MASK_FAILED`
  const { message, attributes } = masked as { message?: unknown; attributes?: unknown };
  if (typeof message !== "string") throw new TypeError();
  if (asked.attributes === undefined) return { message };
  if (typeof attributes !== "object" || attributes === null || Array.isArray(attributes))
    throw new TypeError();
  return { message, attributes: attributes as LogAttributes };
}

/** A key that no other of the object has: the masked one, else with a `#2`, `#3`… suffix, so no entry is dropped. */
function freeKey(key: string, taken: ReadonlySet<string>): string {
  let free = key;
  for (let n = 2; taken.has(free); n += 1) free = `${key}#${String(n)}`;
  return free;
}

/** The attributes with every key (at any depth) through `mask`; masked keys that collide are kept apart. */
function keysMasked(value: unknown, mask: (key: string) => string): unknown {
  if (Array.isArray(value)) return value.map((item: unknown) => keysMasked(item, mask));
  if (typeof value !== "object" || value === null) return value;
  const taken = new Set<string>();
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value)) {
    const own = freeKey(mask(key), taken);
    taken.add(own);
    entries.push([own, keysMasked(item, mask)]);
  }
  return Object.fromEntries(entries);
}

/** `keysMasked` for a mask that may wait (a project's detector). */
async function keysMaskedLater(
  value: unknown,
  mask: (key: string) => Promise<string>,
): Promise<unknown> {
  if (Array.isArray(value)) {
    const items: unknown[] = [];
    for (const item of value as unknown[]) items.push(await keysMaskedLater(item, mask));
    return items;
  }
  if (typeof value !== "object" || value === null) return value;
  const taken = new Set<string>();
  const entries: [string, unknown][] = [];
  for (const [key, item] of Object.entries(value)) {
    const own = freeKey(await mask(key), taken);
    taken.add(own);
    entries.push([own, await keysMaskedLater(item, mask)]);
  }
  return Object.fromEntries(entries);
}

/** The payload with the execution's `sensitive` values hidden and a file shown as its meta, before the mask reads it. */
const preparedOf = (payload: LogPayload, sensitive: PiiPolicySet | undefined): LogPayload => {
  const shown = redactedFilesIn(payload) as LogPayload;
  return sensitive === undefined
    ? shown
    : (mappedStrings(shown, (text) => sensitive.maskNow(text)) as LogPayload);
};

/** `payload` with its attributes' keys masked as its values are: the sensitive values, then the mask's formats. */
const withKeysMasked = (
  payload: LogPayload,
  sensitive: PiiPolicySet | undefined,
  mask: ObservabilityMask,
): LogPayload =>
  payload.attributes === undefined
    ? payload
    : {
        ...payload,
        attributes: keysMasked(payload.attributes, (key) =>
          mask.text(sensitive === undefined ? key : sensitive.maskNow(key)),
        ) as LogAttributes,
      };

/** A mask that answers at once. */
type MaskableNow = ObservabilityMask & Required<Pick<ObservabilityMask, "valueNow">>;

/** Whether a mask answers at once: no project detector among its policies. */
export const isMaskable = (mask: ObservabilityMask): mask is MaskableNow =>
  mask.isSyncOnly === true && mask.valueNow !== undefined;

/** The payload masked at once (`isMaskable`); a mask that throws leaves `MASK_FAILED`. */
export function maskedNow(
  mask: MaskableNow,
  sensitive: PiiPolicySet | undefined,
  payload: LogPayload,
): LogPayload {
  try {
    return checkedPayload(
      mask.valueNow(withKeysMasked(preparedOf(payload, sensitive), sensitive, mask)),
      payload,
    );
  } catch {
    return failedPayload(payload);
  }
}

/** `mask.value` that rejects when the walk gave up (`valueOrThrow`). */
const maskedValue = (mask: ObservabilityMask, data: unknown): Promise<unknown> =>
  mask.valueOrThrow === undefined ? mask.value(data) : mask.valueOrThrow(data);

/** The payload masked with whatever the policies take to find a value (a project's detector may wait). */
export async function maskedLater(
  mask: ObservabilityMask,
  sensitive: PiiPolicySet | undefined,
  payload: LogPayload,
): Promise<LogPayload> {
  try {
    const prepared = preparedOf(payload, sensitive);
    const keyed: LogPayload =
      prepared.attributes === undefined
        ? prepared
        : {
            ...prepared,
            attributes: (await keysMaskedLater(prepared.attributes, async (key) =>
              String(
                await maskedValue(mask, sensitive === undefined ? key : sensitive.maskNow(key)),
              ),
            )) as LogAttributes,
          };
    // a mask that gave up on a string (#1685) rejects here: the whole entry fails, as one whose mask throws does (#1610)
    return checkedPayload(await maskedValue(mask, keyed), payload);
  } catch {
    return failedPayload(payload);
  }
}
