/**
 * #1611 AC1/AC2 edge cases: the strict W3C Trace Context reader the propagation stands on.
 */
import { describe, expect, it } from "vitest";
import {
  formatTraceparent,
  parseTraceparent,
  sanitizeTracestate,
  traceContextOf,
} from "../../src/tracing/w3c-trace-context.js";

const TRACE = "4bf92f3577b34da6a3ce929d0e0e4736";
const SPAN = "00f067aa0ba902b7";
const VALID = `00-${TRACE}-${SPAN}-01`;

describe("AC1: parseTraceparent", () => {
  it("reads a valid version 00 traceparent into its parts", () => {
    expect(parseTraceparent(VALID)).toEqual({
      traceId: TRACE,
      spanId: SPAN,
      traceFlags: 1,
      traceparent: VALID,
    });
  });

  it("trims the value, and reads the flags byte as a number", () => {
    expect(parseTraceparent(`  00-${TRACE}-${SPAN}-00 `)?.traceFlags).toBe(0);
    expect(parseTraceparent(`00-${TRACE}-${SPAN}-ff`)?.traceFlags).toBe(255);
  });

  it.each([
    ["version ff", `ff-${TRACE}-${SPAN}-01`],
    ["another version", `01-${TRACE}-${SPAN}-01`],
    ["an all-zero trace id", `00-${"0".repeat(32)}-${SPAN}-01`],
    ["an all-zero span id", `00-${TRACE}-${"0".repeat(16)}-01`],
    ["upper-case hex", `00-${TRACE.toUpperCase()}-${SPAN}-01`],
    ["an extra segment", `${VALID}-00`],
    ["a short trace id", `00-${TRACE.slice(1)}-${SPAN}-01`],
    ["a long span id", `00-${TRACE}-${SPAN}0-01`],
    ["no flags", `00-${TRACE}-${SPAN}`],
    ["non-hex", `00-${"z".repeat(32)}-${SPAN}-01`],
    ["an empty text", ""],
  ])("refuses %s", (_name, value) => {
    expect(parseTraceparent(value)).toBeUndefined();
  });

  it("refuses a value that is no text", () => {
    expect(parseTraceparent(undefined)).toBeUndefined();
    expect(parseTraceparent(42)).toBeUndefined();
    expect(parseTraceparent({ traceparent: VALID })).toBeUndefined();
  });
});

describe("AC1: sanitizeTracestate", () => {
  it("keeps valid members in order", () => {
    expect(sanitizeTracestate("vendor=abc,other@tenant=1")).toBe("vendor=abc,other@tenant=1");
  });

  it("trims optional whitespace around members", () => {
    expect(sanitizeTracestate(" a=1 ,\tb=2\t")).toBe("a=1,b=2");
  });

  it("drops malformed and empty members and keeps the rest", () => {
    expect(sanitizeTracestate("a=1,,noequals,=nokey,B=upper,c=ok")).toBe("a=1,c=ok");
  });

  it("drops a member whose value has a control or non-ASCII character", () => {
    expect(sanitizeTracestate("a=1,b=x\u0001y,c=café,d=ok")).toBe("a=1,d=ok");
  });

  it("drops a repeated key after its first", () => {
    expect(sanitizeTracestate("a=1,a=2")).toBe("a=1");
  });

  it("keeps at most 32 members", () => {
    const members = Array.from({ length: 40 }, (_, i) => `k${String(i)}=v`);
    expect(sanitizeTracestate(members.join(","))?.split(",")).toHaveLength(32);
  });

  it("keeps at most 512 characters, whole members only", () => {
    const members = Array.from({ length: 30 }, (_, i) => `k${String(i)}=${"x".repeat(30)}`);
    const kept = sanitizeTracestate(members.join(","));
    expect(kept?.length).toBeLessThanOrEqual(512);
    expect(kept?.split(",").every((member) => /^k\d+=x{30}$/.test(member))).toBe(true);
  });

  it("is undefined when nothing is left, or the input is no text", () => {
    expect(sanitizeTracestate("")).toBeUndefined();
    expect(sanitizeTracestate(",,")).toBeUndefined();
    expect(sanitizeTracestate("nonsense")).toBeUndefined();
    expect(sanitizeTracestate(undefined)).toBeUndefined();
    expect(sanitizeTracestate(7)).toBeUndefined();
  });
});

describe("AC1: formatTraceparent and traceContextOf", () => {
  it("formats the parts, sampled by default", () => {
    expect(formatTraceparent({ traceId: TRACE, spanId: SPAN })).toBe(VALID);
    expect(formatTraceparent({ traceId: TRACE, spanId: SPAN, traceFlags: 0 })).toBe(
      `00-${TRACE}-${SPAN}-00`,
    );
  });

  it("a formatted traceparent parses back", () => {
    const text = formatTraceparent({ traceId: TRACE, spanId: SPAN, traceFlags: 3 });
    expect(parseTraceparent(text)).toMatchObject({ traceId: TRACE, spanId: SPAN, traceFlags: 3 });
  });

  it("traceContextOf gives a context only for a valid traceparent, with a sanitized tracestate", () => {
    expect(traceContextOf({ traceparent: VALID, tracestate: "a=1,bad" })).toEqual({
      traceparent: VALID,
      tracestate: "a=1",
    });
    expect(traceContextOf({ traceparent: VALID })).toEqual({ traceparent: VALID });
    expect(traceContextOf({ traceparent: "nope", tracestate: "a=1" })).toBeUndefined();
  });
});
