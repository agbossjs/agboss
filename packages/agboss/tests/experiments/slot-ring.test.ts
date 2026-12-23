/** #1665 AC1: the 1 000-slot ring — an allocation that is the weights, a reweight that moves slots only to and from control, a subject that lands on one slot. */
import fc from "fast-check";
import { describe, expect, it } from "vitest";
import {
  allocated,
  problemsOfWeights,
  reweighted,
  slotOfSubject,
  variantOfSubject,
  weightsOfRing,
} from "../../src/experiments/slot-ring.js";
import { CONTROL, MAX_VARIANTS, SLOT_COUNT } from "../../src/experiments/types.js";

const SALT = "salt-1";

/** The ids of the slots a ring gives `variantId`. */
const slotsOf = (ring: readonly string[], variantId: string): number[] =>
  ring.flatMap((owner, slot) => (owner === variantId ? [slot] : []));

describe("allocated (#1665 AC1)", () => {
  it("gives each variant weightBps / 10 slots and the rest to control", () => {
    const ring = allocated(SALT, { a: 1_000, b: 1_000, c: 500 });

    expect(ring).toHaveLength(SLOT_COUNT);
    expect(weightsOfRing(ring)).toEqual({ a: 1_000, b: 1_000, c: 500 });
    expect(ring.filter((owner) => owner === CONTROL)).toHaveLength(750);
  });

  it("is the same ring for the same salt and weights, another for another salt", () => {
    const first = allocated(SALT, { a: 1_000, b: 500 });

    expect(allocated(SALT, { a: 1_000, b: 500 })).toEqual(first);
    expect(allocated("salt-2", { a: 1_000, b: 500 })).not.toEqual(first);
  });

  it("spreads a variant over the ring, not as one block of neighbours", () => {
    const slots = slotsOf(allocated(SALT, { a: 1_000 }), "a");

    const runs = slots.filter((slot, at) => at > 0 && slot !== (slots[at - 1] ?? 0) + 1).length;

    expect(runs).toBeGreaterThan(50);
  });

  it("allocates nothing to a variant of weight 0 and all of the ring at 10 000", () => {
    expect(weightsOfRing(allocated(SALT, { a: 0 }))).toEqual({});
    expect(weightsOfRing(allocated(SALT, { a: 10_000 }))).toEqual({ a: 10_000 });
  });
});

describe("reweighted (#1665 AC1)", () => {
  it("A 10% to 25%, add D 5%, abort C: B's slots do not move, A keeps its own and gains from control only", () => {
    const before = allocated(SALT, { a: 1_000, b: 1_000, c: 500 });

    const after = reweighted(before, SALT, { a: 2_500, d: 500, c: 0 });

    expect(weightsOfRing(after)).toEqual({ a: 2_500, b: 1_000, d: 500 });
    expect(slotsOf(after, "b")).toEqual(slotsOf(before, "b"));
    expect(slotsOf(after, "a")).toEqual(expect.arrayContaining(slotsOf(before, "a")));
    // the slots C gave up went to control, and A and D took control's — never one from B
    for (const slot of slotsOf(before, "c")) expect(after[slot]).not.toBe("c");
    const changed = before.flatMap((owner, slot) =>
      owner === after[slot] ? [] : [[owner, after[slot]]],
    );
    // the slots C gave up pass through control to A or D; no active variant's slot ever goes to another
    for (const [from, to] of changed)
      expect(from === CONTROL || to === CONTROL || from === "c").toBe(true);
  });

  it("a shrink gives back the slots it claimed last; growing again takes the same ones", () => {
    const first = allocated(SALT, { a: 2_000 });

    const shrunk = reweighted(first, SALT, { a: 500 });
    const grown = reweighted(shrunk, SALT, { a: 2_000 });

    expect(slotsOf(shrunk, "a")).toHaveLength(50);
    expect(slotsOf(shrunk, "a")).toEqual(expect.arrayContaining([]));
    for (const slot of slotsOf(shrunk, "a")) expect(first[slot]).toBe("a");
    expect(grown).toEqual(first);
  });

  it("an unchanged weight changes nothing", () => {
    const ring = allocated(SALT, { a: 1_000, b: 300 });

    expect(reweighted(ring, SALT, { a: 1_000 })).toEqual(ring);
    expect(reweighted(ring, SALT, {})).toEqual(ring);
  });

  it("a variant that wants more than control has left is refused", () => {
    const ring = allocated(SALT, { a: 9_000 });

    expect(() => reweighted(ring, SALT, { b: 2_000 })).toThrow(RangeError);
  });

  it("any sequence of reweights, adds and aborts moves a slot only between a variant and control, and ends at the asked weights", () => {
    const step = fc.record({
      variant: fc.constantFrom("a", "b", "c", "d"),
      bps: fc.integer({ min: 0, max: 400 }).map((slots) => slots * 10),
    });
    fc.assert(
      fc.property(fc.array(step, { minLength: 1, maxLength: 12 }), (steps) => {
        let ring = allocated(SALT, {});
        const wanted: Record<string, number> = {};
        for (const { variant, bps } of steps) {
          const next = { ...wanted, [variant]: bps };
          const total = Object.values(next).reduce((sum, value) => sum + value, 0);
          if (total > 10_000) continue;
          const moved = reweighted(ring, SALT, { [variant]: bps });
          ring.forEach((owner, slot) => {
            const now = moved[slot];
            if (owner !== now) expect(owner === CONTROL || now === CONTROL).toBe(true);
            if (owner !== variant && owner !== CONTROL) expect(now).toBe(owner);
          });
          ring = moved;
          wanted[variant] = bps;
        }
        const expected = Object.fromEntries(Object.entries(wanted).filter(([, bps]) => bps > 0));
        expect(weightsOfRing(ring)).toEqual(expected);
      }),
      { seed: 20_261_223, numRuns: 80 },
    );
  });
});

describe("slotOfSubject and variantOfSubject (#1665 AC1)", () => {
  it("a subject lands on one slot of the ring, the same for ever", () => {
    expect(slotOfSubject(SALT, "thread-1")).toBe(slotOfSubject(SALT, "thread-1"));
    expect(slotOfSubject(SALT, "thread-1")).not.toBe(slotOfSubject("salt-2", "thread-1"));
    const slot = slotOfSubject(SALT, "thread-1");
    expect(slot).toBeGreaterThanOrEqual(0);
    expect(slot).toBeLessThan(SLOT_COUNT);
  });

  it("subjects spread over the slots by the weights: a 10% variant gets about 10% of 20 000 subjects", () => {
    const ring = allocated(SALT, { a: 1_000 });

    const hits = Array.from({ length: 20_000 }, (_, at) =>
      variantOfSubject(ring, SALT, `thread-${String(at)}`),
    ).filter((variant) => variant === "a").length;

    expect(hits).toBeGreaterThan(1_800);
    expect(hits).toBeLessThan(2_200);
  });

  it("the slot of a subject does not depend on the weights: a variant that grows keeps the subjects it had", () => {
    const before = allocated(SALT, { a: 1_000, b: 1_000 });
    const after = reweighted(before, SALT, { a: 2_500 });

    for (let at = 0; at < 2_000; at += 1) {
      const subject = `thread-${String(at)}`;
      const was = variantOfSubject(before, SALT, subject);
      if (was !== CONTROL) expect(variantOfSubject(after, SALT, subject)).toBe(was);
    }
  });
});

describe("problemsOfWeights (#1665)", () => {
  it("accepts weights in whole slots that sum to 10 000 or less over at most 8 variants", () => {
    expect(problemsOfWeights({ a: 1_000, b: 9_000 })).toEqual([]);
    expect(problemsOfWeights({})).toEqual([]);
    const eight = Object.fromEntries(
      Array.from({ length: MAX_VARIANTS }, (_, at) => [`v${String(at)}`, 10]),
    );
    expect(problemsOfWeights(eight)).toEqual([]);
  });

  it("names each refusal by its code", () => {
    const nine = Object.fromEntries(
      Array.from({ length: MAX_VARIANTS + 1 }, (_, at) => [`v${String(at)}`, 10]),
    );

    expect(problemsOfWeights(nine).map((problem) => problem.code)).toEqual([
      "experiment.too-many-variants",
    ]);
    expect(problemsOfWeights({ a: 15 }).map((problem) => problem.code)).toEqual([
      "experiment.invalid-weights",
    ]);
    expect(problemsOfWeights({ a: -10 }).map((problem) => problem.code)).toEqual([
      "experiment.invalid-weights",
    ]);
    expect(problemsOfWeights({ a: 10_010 }).map((problem) => problem.code)).toEqual([
      "experiment.invalid-weights",
    ]);
    expect(problemsOfWeights({ a: 6_000, b: 4_010 }).map((problem) => problem.code)).toEqual([
      "experiment.invalid-weights",
    ]);
    expect(problemsOfWeights({ a: Number.NaN }).map((problem) => problem.code)).toEqual([
      "experiment.invalid-weights",
    ]);
    expect(problemsOfWeights({ a: 0.5 }).map((problem) => problem.code)).toEqual([
      "experiment.invalid-weights",
    ]);
  });

  it("says which variant and why", () => {
    expect(problemsOfWeights({ a: 15 })).toEqual([
      { code: "experiment.invalid-weights", message: expect.stringContaining('"a"') },
    ]);
    expect(problemsOfWeights({ a: 6_000, b: 5_000 })[0]?.message).toContain("11000");
  });
});
