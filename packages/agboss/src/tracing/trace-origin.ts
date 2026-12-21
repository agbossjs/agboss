import type { W3CTraceContext } from "./w3c-trace-context.js";

/** Why a span is linked to another span of another trace (#1611): the hop a trace did not cross as a child. */
export type AgbossSpanLinkKind =
  | "queued-child"
  | "pause-resume"
  | "lease-takeover"
  | "external-caller"
  | "a2a-previous-turn"
  | "execution-fork";

/** A span link: the linked span's `traceparent` (never its `tracestate` where it is not trusted), why, and its numbers. */
export interface AgbossSpanLink {
  readonly traceparent: string;
  readonly tracestate?: string | undefined;
  readonly kind: AgbossSpanLinkKind;
  readonly attributes?: Readonly<Record<string, string | number | boolean>> | undefined;
}

/**
 * Where one pass of an execution's trace begins (#1611): the remote parent its root span continues,
 * if any, and the links it carries. A pass is an `execute`, a `resume`, a recovery after a takeover or
 * a queued child's run; a pass with neither starts a trace of its own.
 */
export interface TraceOrigin {
  readonly parent?: W3CTraceContext | undefined;
  readonly links?: readonly AgbossSpanLink[] | undefined;
  /** The pass answers a follow-up message of a task (A2A): the pausing step is also the previous turn's (`a2a-previous-turn`). */
  readonly isNextTurn?: boolean | undefined;
}

/** The attribute naming a link's kind. */
export const LINK_KIND_ATTRIBUTE = "agboss.link.kind";

/** An origin with `link` added (`undefined` link: as it is). */
export const withLink = (
  origin: TraceOrigin | undefined,
  link: AgbossSpanLink | undefined,
): TraceOrigin | undefined =>
  link === undefined ? origin : { ...origin, links: [...(origin?.links ?? []), link] };

/** What a call may say of the trace it joins (#1611). */
export interface TraceCallOptions {
  /**
   * The caller's W3C trace context: the remote parent of this pass's root span, so a call made from a
   * request already traced (an HTTP webhook handler, a queue consumer) continues its trace. Not valid →
   * ignored. Never stored with the execution: the next pass (a resume, a recovery) is given its own.
   */
  readonly traceContext?: W3CTraceContext | undefined;
  /** Set by the A2A listener on a follow-up of a task: the pause it answers is the previous turn's last span (`a2a-previous-turn` link). */
  readonly isNextTurn?: boolean | undefined;
}
