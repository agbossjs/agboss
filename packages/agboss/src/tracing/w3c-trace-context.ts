import { createHash } from "node:crypto";

/**
 * W3C Trace Context (Level 1, #1611): the `traceparent` and `tracestate` a caller's request carries
 * and the framework continues. Pure and dependency-free: it loads no OpenTelemetry module, so the
 * root import stays lean and an application with no `tracerProvider` still propagates a caller's
 * context over its mesh calls and outbound calls.
 */

/** A trace context as it travels: a validated `traceparent` and, optionally, a sanitized `tracestate`. */
export interface W3CTraceContext {
  /** Validated W3C v00 `traceparent`: `00-<32 lowercase hex>-<16 lowercase hex>-<2 lowercase hex>`. */
  readonly traceparent: string;
  /** Sanitized `tracestate` (at most 32 members and 512 characters, printable ASCII); absent when none. */
  readonly tracestate?: string | undefined;
}

/** The parts of a validated `traceparent`. */
export interface ParsedTraceparent {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags: number;
  /** The `traceparent`, trimmed: what was validated. */
  readonly traceparent: string;
}

// the ids are not all zeros (the lookaheads); version `ff` is no version 00, so it never matches
const TRACEPARENT = /^00-(?!0{32}-)[0-9a-f]{32}-(?!0{16}-)[0-9a-f]{16}-[0-9a-f]{2}$/;
// where the ids and the flags stand in a `traceparent` the pattern matched: `00-` (3), 32 + `-` (33), 16 + `-` (17)
const TRACE_ID_AT = 3;
const SPAN_ID_AT = 36;
const FLAGS_AT = 53;

/** The parts of a W3C `traceparent` (version 00, lowercase hex, no all-zero id); `undefined` otherwise. */
export function parseTraceparent(value: unknown): ParsedTraceparent | undefined {
  if (typeof value !== "string") return undefined;
  const text = value.trim();
  if (!TRACEPARENT.test(text)) return undefined;
  return {
    traceId: text.slice(TRACE_ID_AT, SPAN_ID_AT - 1),
    spanId: text.slice(SPAN_ID_AT, FLAGS_AT - 1),
    traceFlags: Number.parseInt(text.slice(FLAGS_AT), 16),
    traceparent: text,
  };
}

/** The most members and characters a `tracestate` keeps (W3C: 32 members; this bound: 512 characters). */
export const MAX_TRACESTATE_MEMBERS = 32;
export const MAX_TRACESTATE_LENGTH = 512;

// `key=value`: a key of at most 256 characters, a value of printable ASCII 0x20..0x7E without `,` and `=`
const TRACESTATE_MEMBER = /^[a-z0-9][_0-9a-z*/@-]{0,255}=[\x20-\x2b\x2d-\x3c\x3e-\x7e]{1,256}$/;

/** A trimmed `key=value` member of W3C's grammar: its key and the member; `undefined` for a malformed one. */
function memberOf(raw: string): { readonly key: string; readonly member: string } | undefined {
  const member = raw.replace(/^[ \t]+|[ \t]+$/g, "");
  // the key holds no `=`: the first one parts the key from the value
  return TRACESTATE_MEMBER.test(member)
    ? { key: member.slice(0, member.indexOf("=")), member }
    : undefined;
}

/**
 * A `tracestate` made safe to carry on: members split on `,`, each trimmed and checked as W3C's
 * `key=value` (a malformed or empty member is dropped), the first 32 kept, joined while within 512
 * characters. `undefined` when nothing is left or the input is no text.
 */
export function sanitizeTracestate(value: unknown): string | undefined {
  if (typeof value !== "string") return undefined;
  const kept = new Map<string, string>();
  let length = 0;
  for (const raw of value.split(",")) {
    if (kept.size >= MAX_TRACESTATE_MEMBERS) break;
    const found = memberOf(raw);
    if (found === undefined || kept.has(found.key)) continue;
    const added = length + found.member.length + (kept.size === 0 ? 0 : 1);
    if (added > MAX_TRACESTATE_LENGTH) break;
    kept.set(found.key, found.member);
    length = added;
  }
  return kept.size === 0 ? undefined : [...kept.values()].join(",");
}

/** A `traceparent` of its parts (version 00, sampled unless `traceFlags` says another byte). */
export function formatTraceparent(parts: {
  readonly traceId: string;
  readonly spanId: string;
  readonly traceFlags?: number | undefined;
}): string {
  const flags = (parts.traceFlags ?? 1) & 0xff;
  return `00-${parts.traceId}-${parts.spanId}-${flags.toString(16).padStart(2, "0")}`;
}

const SAMPLED = 1;

/** Whether a `traceparent`'s flags say the caller sampled the trace. */
export const isSampled = (traceFlags: number): boolean => (traceFlags & SAMPLED) === SAMPLED;

/** The text's SHA-256 as hex, cut to `length`: where an id is derived rather than random. */
export const hexOf = (text: string, length: number): string =>
  createHash("sha256").update(text).digest("hex").slice(0, length);

const TRACE_ID_LENGTH = 32;
const SPAN_ID_LENGTH = 16;

/** The deterministic trace id of an execution tree: derived from its root's id. */
export const traceIdOfRoot = (rootExecutionId: string): string =>
  hexOf(rootExecutionId, TRACE_ID_LENGTH);

/** The deterministic span id of a step: derived from its idempotency key (and a name, for a nested span). */
export const spanIdOfStep = (idempotencyKey: string, name?: string): string =>
  hexOf(name === undefined ? idempotencyKey : `${idempotencyKey}:${name}`, SPAN_ID_LENGTH);

/** A caller's trace context as given (`undefined`, or one that is not valid, gives none). */
export function traceContextOf(input: {
  readonly traceparent?: unknown;
  readonly tracestate?: unknown;
}): W3CTraceContext | undefined {
  const parsed = parseTraceparent(input.traceparent);
  if (parsed === undefined) return undefined;
  const tracestate = sanitizeTracestate(input.tracestate);
  return tracestate === undefined
    ? { traceparent: parsed.traceparent }
    : { traceparent: parsed.traceparent, tracestate };
}
