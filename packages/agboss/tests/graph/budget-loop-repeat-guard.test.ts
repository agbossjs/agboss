/**
 * #1843 (budget-loop shard) — repeat guard for tools: canonical argument digests, refusing repeats of unsettled
 * unknown or withheld calls, retrying only when every recorded outbound call is settled as not executed, and
 * classifying unknown outbound calls from errors and frame metadata.
 */
import { describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { OutboundCallError } from "../../src/core/error-families/effect-errors.js";
import { McpError } from "../../src/core/error-families/remote-errors.js";
import { argsDigestOf } from "../../src/graph/agent-loop/move-entries.js";
import {
  normalizedArgsDigestOf,
  repeatGuardChecked,
  unknownCallOf,
} from "../../src/graph/agent-loop/repeat-guard.js";
import { PreparedFrom, type PreparedCall } from "../../src/graph/agent-loop/state.js";
import type { UnsettledCallEntry } from "../../src/graph/agent-loop/tool-data.js";
import { HAS_RUN } from "../../src/tools/index.js";

const readyOf = (
  args: Record<string, unknown>,
  remote?: { readonly application: string; readonly executionId: string },
): PreparedCall => ({
  tool: "pay",
  argsDigest: argsDigestOf(args),
  args,
  from: PreparedFrom.Model,
  ...(remote === undefined ? {} : { remote }),
  kind: "ready",
  shown: args,
});

const stateWith = (unsettledCalls: readonly UnsettledCallEntry[]) => ({ unsettledCalls }) as never;

describe("#1843: normalizedArgsDigestOf", () => {
  it("digests a shallow copy of args when no schema is provided", () => {
    expect(normalizedArgsDigestOf({ b: 2, a: 1 })).toBe(argsDigestOf({ a: 1, b: 2 }));
  });

  it("applies schema defaults when input parses to a non-null object", () => {
    const schema = z.object({ a: z.number(), b: z.string().default("x") });
    expect(normalizedArgsDigestOf({ a: 1 }, schema)).toBe(argsDigestOf({ a: 1, b: "x" }));
  });

  it("falls back to raw args when parsing fails, returns a primitive, or returns null", () => {
    expect(normalizedArgsDigestOf({ a: "bad" }, z.object({ a: z.number() }))).toBe(
      argsDigestOf({ a: "bad" }),
    );
    const primitiveSchema = {
      safeParse: () => ({ success: true as const, data: "text" }),
    } as never;
    expect(normalizedArgsDigestOf({ a: 1 }, primitiveSchema)).toBe(argsDigestOf({ a: 1 }));
    const nullSchema = {
      safeParse: () => ({ success: true as const, data: null }),
    } as never;
    expect(normalizedArgsDigestOf({ a: 1 }, nullSchema)).toBe(argsDigestOf({ a: 1 }));
  });
});

describe("#1843: repeatGuardChecked", () => {
  it("returns prepared unchanged when not ready or when there are no unsettled calls", async () => {
    const invalid: PreparedCall = {
      tool: "pay",
      argsDigest: "d",
      args: {},
      from: PreparedFrom.Model,
      kind: "invalid",
    };
    expect(await repeatGuardChecked(stateWith([]), {} as never, invalid)).toBe(invalid);
    expect(
      await repeatGuardChecked(
        stateWith([{ tool: "pay", argsDigest: argsDigestOf({}), why: "withheld" }]),
        {} as never,
        invalid,
      ),
    ).toBe(invalid);

    const safeParse = vi.fn();
    const ready = readyOf({ a: 1 });
    expect(
      await repeatGuardChecked(stateWith([]), {} as never, ready, {
        input: { safeParse },
      } as never),
    ).toBe(ready);
    expect(safeParse).not.toHaveBeenCalled();
  });

  it("skips entries for a different tool or different canonical args digest", async () => {
    const ready = readyOf({ a: 1 });
    const entries: UnsettledCallEntry[] = [
      { tool: "other", argsDigest: argsDigestOf({ a: 1 }), why: "withheld" },
      { tool: "pay", argsDigest: argsDigestOf({ a: 2 }), why: "withheld" },
    ];
    expect(await repeatGuardChecked(stateWith(entries), {} as never, ready)).toBe(ready);
  });

  it("refuses repeating a withheld call even with callId and isCallNotExecuted, preserving remote", async () => {
    const remote = { application: "peer", executionId: "e-1" };
    const ready = readyOf({ a: 1 }, remote);
    const isCallNotExecuted = vi.fn(() => Promise.resolve(true));
    const out = await repeatGuardChecked(
      stateWith([
        { tool: "pay", argsDigest: argsDigestOf({ a: 1 }), why: "withheld", callId: "k-w" },
      ]),
      { isCallNotExecuted } as never,
      ready,
    );
    expect(out).toMatchObject({
      kind: "replied",
      remote,
      repeatRefusal: { code: "tool.repeat-withheld", why: "withheld", callId: "k-w" },
    });
    expect(isCallNotExecuted).not.toHaveBeenCalled();
    expect((out as { message: string }).message).toContain("pay");
  });

  it("refuses repeating an unknown-outcome call with callId and no remote field when absent", async () => {
    const ready = readyOf({ a: 1 });
    const out = await repeatGuardChecked(
      stateWith([
        {
          tool: "pay",
          argsDigest: argsDigestOf({ a: 1 }),
          why: "unknown-outcome",
          callId: "k-1",
        },
      ]),
      {} as never,
      ready,
    );
    expect(out).toMatchObject({
      kind: "replied",
      repeatRefusal: { code: "tool.repeat-unknown-outcome", why: "unknown-outcome", callId: "k-1" },
    });
    expect("remote" in out).toBe(false);
    expect((out as { message: string }).message).toContain("k-1");
  });

  it("falls back to callId when callIds is empty, and refuses when neither is present", async () => {
    const isCallNotExecuted = vi.fn(() => Promise.resolve(true));
    const ready = readyOf({ a: 1 });
    const refused = await repeatGuardChecked(
      stateWith([
        {
          tool: "pay",
          argsDigest: argsDigestOf({ a: 1 }),
          why: "unknown-outcome",
          callIds: [],
        },
      ]),
      { isCallNotExecuted } as never,
      ready,
    );
    expect(refused).toMatchObject({
      kind: "replied",
      repeatRefusal: { code: "tool.repeat-unknown-outcome", why: "unknown-outcome" },
    });
    expect("callId" in (refused as { repeatRefusal: object }).repeatRefusal).toBe(false);
    expect(isCallNotExecuted).not.toHaveBeenCalled();

    const allowed = await repeatGuardChecked(
      stateWith([
        {
          tool: "pay",
          argsDigest: argsDigestOf({ a: 1 }),
          why: "unknown-outcome",
          callId: "k-fallback",
          callIds: [],
        },
      ]),
      { isCallNotExecuted } as never,
      ready,
    );
    expect(allowed).toBe(ready);
    expect(isCallNotExecuted).toHaveBeenCalledExactlyOnceWith("k-fallback");
  });

  it("allows retry when all callIds are settled not executed, and refuses if any is not", async () => {
    const ready = readyOf({ a: 1 });
    const entry: UnsettledCallEntry = {
      tool: "pay",
      argsDigest: argsDigestOf({ a: 1 }),
      why: "unknown-outcome",
      callId: "k-1",
      callIds: ["k-1", "k-2"],
    };

    const allow = vi.fn(() => Promise.resolve(true));
    expect(
      await repeatGuardChecked(stateWith([entry]), { isCallNotExecuted: allow } as never, ready),
    ).toBe(ready);
    expect(allow.mock.calls).toEqual([["k-1"], ["k-2"]]);

    const mixed = vi.fn((id: string) => Promise.resolve(id === "k-1"));
    const refused = await repeatGuardChecked(
      stateWith([entry]),
      { isCallNotExecuted: mixed } as never,
      ready,
    );
    expect(refused).toMatchObject({
      kind: "replied",
      repeatRefusal: { code: "tool.repeat-unknown-outcome", callId: "k-1" },
    });
  });

  it("uses tool.input defaults when computing digest for matching", async () => {
    const tool = { input: z.object({ a: z.number(), b: z.string().default("x") }) } as never;
    const ready = readyOf({ a: 1 });
    const out = await repeatGuardChecked(
      stateWith([{ tool: "pay", argsDigest: argsDigestOf({ a: 1, b: "x" }), why: "withheld" }]),
      {} as never,
      ready,
      tool,
    );
    expect(out).toMatchObject({ kind: "replied" });
  });
});

describe("#1843: unknownCallOf", () => {
  it("returns undefined for ok/non-unknown errors with no outbound unknown calls", () => {
    expect(unknownCallOf(undefined, undefined)).toBeUndefined();
    expect(unknownCallOf({ kind: "ok", value: 1 }, new Map())).toBeUndefined();
    expect(
      unknownCallOf(
        {
          kind: "error",
          message: "nope",
          cause: new McpError.Unavailable({
            cause: new Error("x"),
            isNotExecuted: true,
          }),
        },
        undefined,
      ),
    ).toBeUndefined();
    expect(
      unknownCallOf(
        {
          kind: "error",
          message: "other",
          cause: new McpError.Contract({ message: "other" }),
        },
        undefined,
      ),
    ).toBeUndefined();
  });

  it("returns empty object when an error indicates unknown outcome without a callId", () => {
    expect(
      unknownCallOf(
        {
          kind: "error",
          message: "has run",
          cause: new McpError.Contract({ message: HAS_RUN }),
        },
        undefined,
      ),
    ).toEqual({});
    expect(
      unknownCallOf(
        {
          kind: "error",
          message: "down",
          cause: new McpError.Unavailable({ cause: new Error("x") }),
        },
        undefined,
      ),
    ).toEqual({});
    expect(unknownCallOf(undefined, new Map([["a", ""]]))).toEqual({});
  });

  it("returns single callId or both callId and callIds, skipping empty outbound ids", () => {
    const unreconciled = new OutboundCallError.Unreconciled({
      call: "c",
      target: "t",
      operation: "op",
      idempotencyKey: "k-err",
      reason: "reconcile.unknown",
      detail: "unknown",
    });
    expect(unknownCallOf({ kind: "error", message: "u", cause: unreconciled }, undefined)).toEqual({
      callId: "k-err",
    });
    expect(
      unknownCallOf(
        { kind: "error", message: "u", cause: unreconciled },
        new Map([
          ["x", ""],
          ["y", "k-2"],
          ["z", "k-err"],
        ]),
      ),
    ).toEqual({ callId: "k-err", callIds: ["k-err", "k-2"] });
  });
});
