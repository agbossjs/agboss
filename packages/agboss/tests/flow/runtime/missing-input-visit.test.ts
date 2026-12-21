/**
 * #1571, the visit's side of the ask: what reading the people's replies cost is added to the visit's own spend, and a
 * visit whose node writes nothing still puts the supplied values into the scope it checkpoints (`keptScope`). The
 * whole cycle through an application is `tests/app/missing-input-ask.test.ts`.
 */
import { asFixture } from "../../helpers/as-fixture.js";
import { describe, expect, it } from "vitest";
import {
  askedVisitOf,
  keptScope,
  notAsked,
  withAskedUsage,
} from "../../../src/flow/runtime/missing-input-visit.js";
import type { RuntimeGraph, RuntimeNode } from "../../../src/flow/runtime/graph-model.js";
import { testFrame } from "../../helpers/frame.js";
import type { UsageRecord } from "../../../src/finops/usage.js";

const usage = (label: string): UsageRecord => asFixture<UsageRecord>({ label });

describe("#1571: the visit with what the ask supplied", () => {
  it("the replies' reading cost is merged after the step's own spend; none leaves the outcome as it is", () => {
    const outcome = { usage: [usage("step")], value: 1 };

    expect(withAskedUsage(outcome, { state: {} as never, usage: [usage("reply")] })).toEqual({
      usage: [usage("step"), usage("reply")],
      value: 1,
    });
    expect(withAskedUsage(outcome, { state: {} as never, usage: [] })).toBe(outcome);
  });

  it("a node that writes nothing keeps the supplied scope; one that writes, or a visit that was asked nothing, is left as it is", () => {
    const state = { scope: { a: 1 } } as never;
    const effective = { scope: { a: 1, b: 2 } } as never;

    const nothing: { path: string[]; scope?: unknown } = { path: [] };
    expect(keptScope(nothing, state, effective)).toEqual({ path: [], scope: { a: 1, b: 2 } });
    const written = { scope: { c: 3 } };
    expect(keptScope(written, state, effective)).toBe(written);
    expect(keptScope(nothing, state, state)).toBe(nothing);
  });
});

describe("#1571: a visit that was asked nothing", () => {
  const deps = {
    graph: asFixture<RuntimeGraph>({ nodes: new Map() }),
    missingInput: undefined,
    limits: { budgets: {} as never },
  } as never;
  const node = asFixture<RuntimeNode>({ id: "n", fields: [] });

  it("goes on with its state as it is — never a copy — with or without a config, and no spend", async () => {
    const state = { scope: { a: 1 }, usage: [], path: [] } as never;

    for (const config of [undefined, {}, { signal: new AbortController().signal }]) {
      const asked = await askedVisitOf(deps, node, state, config, testFrame());

      expect(asked.state).toBe(state);
      expect(asked.usage).toEqual([]);
    }
  });
});

describe("#1571: a visit nobody was asked for yet", () => {
  it("is the visit's own state and no spend, and each is a fresh object", () => {
    const state = { scope: { a: 1 } } as never;

    const first = notAsked(state);

    expect(first.state).toBe(state);
    expect(first.usage).toStrictEqual([]);
    expect(notAsked(state).usage).not.toBe(first.usage);
  });
});
