import type { SpanHandle } from "../tracing/internal-spans.js";
import { errorRecordOf } from "../core/error-record.js";
import { shortKeyOrThrow } from "./outbound-call-keys.js";
import type { FrameSpec } from "../flow/context/frame.js";
import { nodeEventOf } from "../flow/observers/execution-event.js";
import type {
  OutboundCallEventOutcome,
  OutboundCallClosedLease,
} from "../infrastructure/execution-audit-log.repository.js";
import type { Clock } from "../infrastructure/clock.js";
import type { FrameworkLog, LogSubject } from "../infrastructure/logger.js";
import type { EffectKey, FencedEffectOrigin } from "../infrastructure/fenced-effect.repository.js";
import type {
  OutboundCallFailure,
  OutboundCallRecord,
  OutboundCallRepository,
  OutboundCallStatus,
} from "../infrastructure/outbound-call.repository.js";
import {
  payloadTooLargeError,
  REDACTED,
  unmaskedError,
  type OutboundCallPart,
} from "./outbound-call-errors.js";
import type {
  OutboundCall,
  OutboundCallLookup,
  OutboundCallOutcome,
  OutboundCallRun,
  OutboundCallSendStatus,
  OutboundCallResultNotStoredReason,
} from "./outbound-call-types.js";
import { Ttl, type Bytes, type Milliseconds } from "../units/index.js";

/**
 * The parts of the outbound-call protocol (#505), loaded with it: one call in flight and what it
 * stores. Everything an intent stores — its request, its result, its failure's text — is masked
 * **when it is written**, by the calling frame's mask (the application's and that workflow's PII
 * policies), so every read surface shows what is stored as it is; `send` and the step get the real
 * values in memory only. No mask where policies exist fails closed: nothing stored raw.
 */

/** What the protocol runs on: the store and the application's settings. */
export interface OutboundCallParts {
  readonly repository: OutboundCallRepository;
  /** Whether a request is stored only masked: the application lists PII policies (set by the assembly). */
  readonly requiresMask: boolean;
  /** The calls the instance is making now, by key (`Idempotency`'s own): what a second one joins. */
  readonly live: Map<string, LiveCall>;
  /** The attempt owners this instance is sending under now (#508): their attempts are in flight. */
  readonly owners: Set<string>;
  /** The instance's log (#508): two attempts that reached the other system, a late answer. */
  readonly log: FrameworkLog;
  /** The application's clock (#658): its monotonic time ages a key between the read and the resend. */
  readonly clock: Pick<Clock, "monotonicNow" | "now" | "sleep">;
}

/** How a call this instance makes ended (#508): `isAnswered` once the other system answered it. */
export interface CallAnswer {
  isAnswered: boolean;
  /**
   * The attempt passed its `timeout` and its `send` is still out (#1317): its owner stays live — no
   * call of this instance reconciles or resends it — until the late answer settles it.
   */
  isLate?: boolean;
  /** Settled when the late answer of a timed-out attempt did: its lease is kept open until then. */
  lateTail?: Promise<void>;
}

/**
 * A call this instance is making now: what it does (#508: its fingerprint), its outcome and whether
 * its error, if any, is the other system's answer — whatever was thrown, an object or not.
 */
export interface LiveCall {
  readonly fingerprint: string | undefined;
  readonly outcome: Promise<OutboundCallOutcome<unknown>>;
  readonly answer: CallAnswer;
}

/** One call in flight: its parts, key, options, the step's frame and the key it goes with. */
export interface CallRun<TRequest, TResult> {
  readonly parts: OutboundCallParts;
  readonly key: EffectKey;
  readonly options: OutboundCallRun<TRequest, TResult>;
  readonly frame: FrameSpec;
  readonly idempotencyKey: string;
  /** Whether the other system answered its attempt with an error: what a joined call shares. */
  readonly answer: CallAnswer;
}

/**
 * When a row that is written at `now` may be removed (#1317): `ttl` later on the application's
 * clock, `null` for `Ttl.Forever` (never).
 */
export const expiryOf = (
  clock: Pick<Clock, "now">,
  ttl: Milliseconds | Ttl.Forever,
): Date | null => (ttl === Ttl.Forever ? null : new Date(clock.now().getTime() + ttl));

/** When the intent of `run` that ends now may be removed: its call's `ttl` from now. */
export const endExpiryOf = (run: {
  readonly parts: { readonly clock: Pick<Clock, "now"> };
  readonly options: { readonly ttl: Milliseconds | Ttl.Forever };
}): Date | null => expiryOf(run.parts.clock, run.options.ttl);

/**
 * `value` as the store keeps it: masked by the frame's mask, as JSON, within the limit — else
 * `OutboundCallError.PayloadTooLarge`; no mask while the application lists policies →
 * `OutboundCallError.Unmasked` (never stored raw).
 */
export async function storedJson<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  part: OutboundCallPart,
  value: unknown,
): Promise<string> {
  const mask = run.frame.execution.observability;
  if (mask === undefined && run.parts.requiresMask) throw unmaskedError(run.key.name);
  // a field marked `sensitive` keeps its value: a replay gives the step what the call answered
  const kept = mask?.stored === undefined ? mask?.value(value) : mask.stored(value);
  const text = JSON.stringify(mask === undefined ? value : await kept);
  const size = Buffer.byteLength(text, "utf8") as Bytes;
  const { maxPayloadSize } = run.options;
  if (size > maxPayloadSize)
    throw payloadTooLargeError({ call: run.key.name, part, size, maxPayloadSize });
  return text;
}

/**
 * The error a failed call is recorded with: its name, code and text, never a payload — the text
 * (free, it may name a person) masked like the request; no mask where policies exist → redacted.
 */
export async function maskedFailureOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  error: unknown,
): Promise<OutboundCallFailure> {
  const { name, code, message } = errorRecordOf(error);
  return { name, code, message: await maskedTextOf(run, message) };
}

/**
 * `text` as the frame's mask shows it — a failure's message, `reconcile`'s reason — `[redacted]`
 * where the application lists policies and the frame has no mask, or where masking failed (#508):
 * never stored or thrown as it is.
 */
export async function maskedTextOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  text: string,
): Promise<string> {
  const mask = run.frame.execution.observability;
  const redacted = (): string => {
    const why = `a text of outbound call "${run.key.name}" (${run.options.operation} on ${run.options.target}) is stored ${REDACTED}: no mask could be applied to it`;
    run.parts.log.warn("outbound-call.text-redacted", why, subjectOf(run));
    return REDACTED;
  };
  if (mask === undefined) return run.parts.requiresMask ? redacted() : text;
  return mask.traceData(text).then(String, redacted);
}

/** What a log entry of `run` is about: its execution and tenant. */
export const subjectOf = <TRequest, TResult>(run: CallRun<TRequest, TResult>): LogSubject => ({
  executionId: run.frame.execution.executionId,
  tenantId: run.key.tenantId,
});

/** The key of what a completed attempt stores in place of a result it could not store (#508). */
export const RESULT_NOT_STORED = "agboss:result-not-stored";

/** The codes a marker may name (#890): what kept a result from being stored. */
const NOT_STORED_REASONS: readonly OutboundCallResultNotStoredReason[] = [
  "outbound-call.payload-too-large",
  "outbound-call.unmasked",
  "outbound-call.result-unstorable",
];

/** Why a failure to store a result kept it from being stored: its code, else `result-unstorable`. */
function notStoredReasonOf(code: unknown): OutboundCallResultNotStoredReason {
  return NOT_STORED_REASONS.find((reason) => reason === code) ?? "outbound-call.result-unstorable";
}

/** The code a stored result's marker names, when `stored` is one (#508). */
export function notStoredOf(stored: unknown): OutboundCallResultNotStoredReason | undefined {
  if (typeof stored !== "object" || stored === null || !(RESULT_NOT_STORED in stored))
    return undefined;
  return notStoredReasonOf(Reflect.get(stored, RESULT_NOT_STORED));
}

/**
 * What a completed attempt stores of `result` (#508): the masked JSON — or, when it cannot be stored
 * (above the limit, refused by the mask), a marker saying so: the call happened, so the attempt
 * ends `Completed` either way, never `Failed` (which would send it again).
 */
export async function storedResultOf<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  result: unknown,
): Promise<string> {
  try {
    return await storedJson(run, "result", result);
  } catch (error) {
    const { code } = errorRecordOf(error);
    const why = `the result of outbound call "${run.key.name}" (${run.options.operation} on ${run.options.target}) was not stored (${code}): its intent is completed without it — a replay fails with OutboundCallError.ResultNotStored`;
    run.parts.log.warn("outbound-call.result-not-stored", why, subjectOf(run));
    return JSON.stringify({ [RESULT_NOT_STORED]: notStoredReasonOf(code) });
  }
}

/** What `send` gets: the real request, in memory only. */
export const callOf = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  attempt: number,
  signal: AbortSignal,
  span: Pick<SpanHandle, "traceparent" | "traceHeaders">,
): OutboundCall<TRequest> => ({
  idempotencyKey: run.idempotencyKey,
  shortKey: (length) => shortKeyOrThrow(run.idempotencyKey, length),
  request: run.options.request,
  attempt,
  target: run.options.target,
  operation: run.options.operation,
  signal,
  traceparent: span.traceparent,
  traceHeaders: span.traceHeaders,
});

/**
 * What the lookup gets: the request as stored (masked), the key to look the call up by, when its
 * pending attempt started and how old its key is (#658).
 */
export const lookupOf = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  found: OutboundCallRecord,
  ages: Pick<OutboundCallLookup, "attemptStartedAt" | "keyAge">,
): OutboundCallLookup => ({
  idempotencyKey: run.idempotencyKey,
  shortKey: (length) => shortKeyOrThrow(run.idempotencyKey, length),
  storedRequest: found.request,
  attempt: found.attempt,
  ...ages,
  target: run.options.target,
  operation: run.options.operation,
  signal: run.frame.execution.signal,
});

/** An outcome of the call: `result` a copy the step owns (JSON in, JSON out). */
export const outcomeOf = <TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  status: OutboundCallSendStatus,
  result: unknown,
  attempt: number,
): OutboundCallOutcome<TResult> => ({
  status,
  // the JSON of a result of this call: what `send` or `reconcile` answered, or what was stored
  result: JSON.parse(JSON.stringify(result)) as TResult,
  attempt,
  // the call's wire key: an HMAC, never a business key (#1317d)
  idempotencyKey: run.idempotencyKey,
});

/** What a move tells besides its state (#508): who made a replay, the newer attempt, a closed lease. */
export interface OutboundCallMoveFacts {
  readonly replayedFrom?: FencedEffectOrigin | undefined;
  readonly supersededBy?: number | undefined;
  readonly closedLease?: OutboundCallClosedLease | undefined;
}

/** Tells the audit log and `onOutboundCall` of a move of the call (#505): never its payload. */
export function told<TRequest, TResult>(
  run: CallRun<TRequest, TResult>,
  outcome: OutboundCallEventOutcome,
  [status, attempt]: readonly [OutboundCallStatus, number],
  extras: OutboundCallMoveFacts = {},
): void {
  const { key, options, frame } = run;
  const facts = Object.fromEntries(
    Object.entries(extras).filter(([, value]) => value !== undefined),
  );
  frame.execution.lease?.recordOutboundCall?.({
    event: nodeEventOf(frame),
    ...{ name: key.name, target: options.target, operation: options.operation },
    ...{ status, attempt, outcome, scopeKey: key.scopeKey, token: key.token },
    ...facts,
  });
}
