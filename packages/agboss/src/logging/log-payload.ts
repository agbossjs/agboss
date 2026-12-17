import { redactedFilesIn } from "../a2a/files/a2a-file-scrub.js";
import type { LogAttributes, LogAttributeValue } from "../infrastructure/logger.js";
import type { ObservabilityMask } from "../pii/observability-mask.js";
import type { PiiPolicySet } from "../pii/policy-set.js";
import { mappedStrings } from "../pii/strings.js";

/**
 * What a log call's text and attributes become before any sink sees them (#1610): JSON-safe data first,
 * then the workflow chain's `@PiiPolicy` masks — the execution's `sensitive` context values, the
 * policies' formats and a project's own detector, a file's bytes shown as their size and hash — and a
 * mask that throws or answers with the wrong shape leaves `MASK_FAILED`, never the raw values.
 */

/** What an entry's text and attributes become when the mask throws or answers with a wrong shape. */
export const MASK_FAILED = "<masked: the PII mask failed>";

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

/** The payload of a failed mask: never the raw values. */
export function failedPayload(payload: LogPayload): LogPayload {
  return {
    message: MASK_FAILED,
    ...(payload.attributes === undefined ? {} : { attributes: { maskedError: MASK_FAILED } }),
  };
}

/** The result of a mask, when it has the shape of what was asked. */
function checkedPayload(masked: unknown, asked: LogPayload): LogPayload {
  if (typeof masked !== "object" || masked === null) throw new TypeError("not a record");
  const { message, attributes } = masked as { message?: unknown; attributes?: unknown };
  if (typeof message !== "string") throw new TypeError("no message");
  if (asked.attributes === undefined) return { message };
  if (typeof attributes !== "object" || attributes === null || Array.isArray(attributes))
    throw new TypeError("no attributes");
  return { message, attributes: attributes as LogAttributes };
}

/** The payload with the execution's `sensitive` values hidden and a file shown as its meta, before the mask reads it. */
const preparedOf = (payload: LogPayload, sensitive: PiiPolicySet | undefined): unknown => {
  const shown = redactedFilesIn(payload);
  return sensitive === undefined ? shown : mappedStrings(shown, (text) => sensitive.maskNow(text));
};

/** Whether a mask answers at once: no project detector among its policies. */
export const isMaskable = (mask: ObservabilityMask): boolean =>
  mask.isSyncOnly === true && mask.valueNow !== undefined;

/** The payload masked at once (`isMaskable`); a mask that throws leaves `MASK_FAILED`. */
export function maskedNow(
  mask: ObservabilityMask,
  sensitive: PiiPolicySet | undefined,
  payload: LogPayload,
): LogPayload {
  try {
    return checkedPayload(mask.valueNow?.(preparedOf(payload, sensitive)), payload);
  } catch {
    return failedPayload(payload);
  }
}

/** The payload masked with whatever the policies take to find a value (a project's detector may wait). */
export async function maskedLater(
  mask: ObservabilityMask,
  sensitive: PiiPolicySet | undefined,
  payload: LogPayload,
): Promise<LogPayload> {
  try {
    return checkedPayload(await mask.value(preparedOf(payload, sensitive)), payload);
  } catch {
    return failedPayload(payload);
  }
}
