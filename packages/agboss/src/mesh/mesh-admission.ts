import { LimitError } from "../core/error-families/limit-errors.js";
import type { InboundMesh, TrustedMesh } from "./inbound-mesh.js";
import { dollarsOf, millisecondsOf } from "./mesh-durations.js";
import type { ExecutionOrigin, MeshEnvelope } from "./mesh-envelope.js";
import { type MeshLimitError } from "./mesh-errors.js";
import type { MeshEntry } from "./mesh-hop.js";
import { parseTraceparent, sanitizeTracestate } from "../tracing/w3c-trace-context.js";

/**
 * A receiver's check of an envelope's call chain (#398 PR 1), before anything runs: its own entry
 * already in the chain → `LimitError.MeshLoop`; the chain as long as its `maxMeshHops` →
 * `LimitError.Hops`. Applied to any envelope — trusted or not: a caller can only make its own
 * request fail with it (Security 4).
 */

/** What refuses a request: the receiver's entry and its `maxMeshHops`. */
export interface MeshReceiver {
  readonly entry: MeshEntry;
  readonly maxMeshHops: number;
}

/** The limit an envelope's chain meets at `receiver`; `undefined` when it may run. */
export function meshRefusalOf(
  receiver: MeshReceiver,
  envelope: MeshEnvelope | undefined,
): MeshLimitError | undefined {
  if (envelope === undefined) return undefined;
  const { entry, maxMeshHops } = receiver;
  const chain = envelope.callChain;
  const isLoop = chain.some(
    (hop) => hop.application === entry.application && hop.start === entry.start,
  );
  if (isLoop) return new LimitError.MeshLoop({ meshEntry: entry, callChain: chain });
  if (chain.length >= maxMeshHops)
    return new LimitError.Hops({ meshEntry: entry, callChain: chain, maxMeshHops });
  return undefined;
}

/** How a transport reads the caller's trace context (#1611). */
export interface IncomingTrace {
  /** The caller's `tracestate` header / `_meta` entry. */
  readonly tracestate?: unknown;
  /** The listener's `trustIncomingTraceContext`: its callers' trace context is adopted as the remote parent. */
  readonly trustIncoming?: boolean | undefined;
}

/**
 * What the caller's trace context makes of the receiver's trace (#1611): a verified `@Mesh` peer (or a
 * listener that trusts incoming context) is the remote parent, `tracestate` kept; any other caller is
 * only linked to (`external-caller`) — the receiver starts a trace of its own, so a public endpoint's
 * caller can neither join nor collide with another tenant's trace.
 */
function traceOf(
  traceparent: unknown,
  isParent: boolean,
  incoming: IncomingTrace | undefined,
): Pick<InboundMesh, "traceId" | "traceparent" | "tracestate" | "externalCaller"> {
  const parsed = parseTraceparent(traceparent);
  if (parsed === undefined) return {};
  if (!isParent) return { externalCaller: parsed.traceparent };
  const tracestate = sanitizeTracestate(incoming?.tracestate);
  return {
    traceId: parsed.traceId,
    traceparent: parsed.traceparent,
    ...(tracestate === undefined ? {} : { tracestate }),
  };
}

/** Whether the caller's span is the remote parent: a verified peer's, or a listener that trusts incoming context (#1611). */
const isTraceParent = (
  envelope: MeshEnvelope | undefined,
  peer: string | undefined,
  incoming: IncomingTrace | undefined,
): boolean => (envelope !== undefined && peer !== undefined) || incoming?.trustIncoming === true;

/**
 * What an admitted request hands its execution: the envelope's chain, the caller's trace and —
 * when `peer` is the envelope's verified issuer (#398 PR 2) — what it trusts: the origin, the
 * caller's budget and time left.
 */
export function inboundMeshOfRequest(
  envelope: MeshEnvelope | undefined,
  traceparent: unknown,
  peer?: string,
  incoming?: IncomingTrace,
): InboundMesh | undefined {
  const trace = traceOf(traceparent, isTraceParent(envelope, peer, incoming), incoming);
  const hasTrace = Object.keys(trace).length > 0;
  if (envelope === undefined && !hasTrace) return undefined;
  const chain = envelope?.callChain ?? [];
  const trusted =
    envelope === undefined || peer === undefined ? undefined : trustedOf(envelope, peer);
  return {
    chain,
    ...trace,
    ...(trusted === undefined ? {} : { trusted }),
  };
}

/** A trusted peer's claims, as its execution keeps them. */
function trustedOf(envelope: MeshEnvelope, peer: string): TrustedMesh {
  const budget = dollarsOf(envelope.budget?.remaining);
  const budgetTokens = envelope.budget?.remainingTokens;
  const deadline = millisecondsOf(envelope.deadline?.remaining);
  const origin: ExecutionOrigin = {
    ...envelope.origin,
    application: peer,
    hops: envelope.callChain.length,
  };
  return {
    origin,
    ...(budget === undefined ? {} : { budget }),
    ...(budgetTokens === undefined ? {} : { budgetTokens }),
    ...(deadline === undefined ? {} : { deadline }),
  };
}
