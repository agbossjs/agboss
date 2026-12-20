/**
 * #1611: the trace an A2A request brings, read from the mesh the listener built of it: the caller's
 * `traceparent` and `tracestate` as headers, and whether the listener trusts them.
 */
import { describe, expect, it } from "vitest";
import { inboundMeshOfA2A, requestMeshOf } from "../../../src/a2a/server/a2a-mesh-admission.js";

const TRACEPARENT = `00-${"a".repeat(32)}-${"b".repeat(16)}-01`;
const verdict = { isAdmitted: true as const, envelope: undefined, verified: undefined };

describe("#1611: requestMeshOf keeps the trace the request brought", () => {
  it("the tracestate and the listener's trust, as given", () => {
    expect(
      requestMeshOf(verdict, undefined, TRACEPARENT, { tracestate: "a=1", trustIncoming: true }),
    ).toStrictEqual({
      envelope: undefined,
      trusted: undefined,
      traceparent: TRACEPARENT,
      tracestate: "a=1",
      trustIncoming: true,
    });
  });

  it("no trace facts at all: none are made up", () => {
    expect(requestMeshOf(verdict, undefined, undefined)).toStrictEqual({
      envelope: undefined,
      trusted: undefined,
      traceparent: undefined,
      tracestate: undefined,
      trustIncoming: undefined,
    });
  });
});

describe("#1611: inboundMeshOfA2A hands the execution the caller's trace", () => {
  const mesh = (extra: object) => ({
    envelope: undefined,
    trusted: undefined,
    traceparent: TRACEPARENT,
    ...extra,
  });

  it("a listener that trusts incoming context: the caller's span is the parent, tracestate and all", () => {
    expect(inboundMeshOfA2A(mesh({ tracestate: "a=1", trustIncoming: true }))).toStrictEqual({
      chain: [],
      traceId: "a".repeat(32),
      traceparent: TRACEPARENT,
      tracestate: "a=1",
    });
  });

  it("a listener that does not: the caller's span is only linked to, its tracestate dropped", () => {
    expect(inboundMeshOfA2A(mesh({ tracestate: "a=1" }))).toStrictEqual({
      chain: [],
      externalCaller: TRACEPARENT,
    });
  });
});
