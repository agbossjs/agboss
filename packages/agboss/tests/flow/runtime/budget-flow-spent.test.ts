/**
 * #1586 (budget-flow shard) — what a visit's outcome becomes with what its code reported besides it: the node's usage then
 * the services', the node's action and A2A calls then the ones its code made — each list as a copy, in order.
 */
import { describe, expect, it } from "vitest";
import { spentOf } from "../../../src/flow/runtime/visit-spent.js";

const reported = (parts: object = {}) =>
  ({ usage: [], children: [], actionCalls: [], a2aCalls: [], piiTokens: {}, ...parts }) as never;

describe("#1586: spentOf", () => {
  it("is the node's lists, then what its code reported, in order; the rest of the outcome as it was", () => {
    const outcome = {
      read: ["r"],
      usage: [{ caller: "node" }],
      actionCalls: [{ at: "node-action" }],
      a2aCalls: [{ at: "node-a2a" }],
    } as never;

    const spent = spentOf(
      outcome,
      reported({
        usage: [{ caller: "service" }],
        actionCalls: [{ at: "reported-action" }],
        a2aCalls: [{ at: "reported-a2a" }],
      }),
    );

    expect(spent).toEqual({
      read: ["r"],
      usage: [{ caller: "node" }, { caller: "service" }],
      actionCalls: [{ at: "node-action" }, { at: "reported-action" }],
      a2aCalls: [{ at: "node-a2a" }, { at: "reported-a2a" }],
    });
  });

  it("an outcome with no lists has the reported ones; with none reported, empty lists", () => {
    expect(
      spentOf({ read: [] } as never, reported({ actionCalls: [{ a: 1 }], a2aCalls: [{ b: 2 }] })),
    ).toEqual({ read: [], usage: [], actionCalls: [{ a: 1 }], a2aCalls: [{ b: 2 }] });
    expect(spentOf({ read: [] } as never, reported())).toEqual({
      read: [],
      usage: [],
      actionCalls: [],
      a2aCalls: [],
    });
  });
});
