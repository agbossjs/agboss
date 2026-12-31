/** #1609: where a subject lands is for ever, so the ring of a salt is pinned here: a release that changes it moves every conversation. */
import { createHash } from "node:crypto";
import { beforeEach, describe, expect, it, vi } from "vitest";

const hashed = vi.hoisted(() => vi.fn<() => void>());
vi.mock(import("node:crypto"), async (importOriginal) => {
  const real = await importOriginal();
  const createHash: typeof real.createHash = (...given) => {
    hashed();
    return real.createHash(...given);
  };
  return { ...real, createHash };
});

const { allocated, problemsOfWeights, reweighted, slotOfSubject, unitOfSubject, weightsOfRing } =
  await import("../../src/experiments/slot-ring.js");

const slotsOf = (ring: readonly string[], variantId: string): number[] =>
  ring.flatMap((owner, slot) => (owner === variantId ? [slot] : []));

beforeEach(() => {
  hashed.mockClear();
});

describe("the ring of a salt", () => {
  it("is the same in every release", () => {
    expect(slotOfSubject("salt-1", "thread-1")).toBe(359);
    expect(unitOfSubject("salt-1", "a", "x-1")).toBe(2_176);
    expect(slotsOf(allocated("salt-1", { a: 50 }), "a")).toEqual([317, 327, 582, 727, 908]);
  });

  it("gives its slots in the same order in every release, to the last one", async () => {
    // a module that knows no order yet: this test works the order out itself, whatever ran before it
    vi.resetModules();
    const fresh = await import("../../src/experiments/slot-ring.js");
    const each = Object.fromEntries(
      Array.from({ length: 1_000 }, (_, at) => [`v${String(at).padStart(3, "0")}`, 10]),
    );
    const ring = fresh.allocated("salt-1", each);
    expect(ring).toHaveLength(1_000);
    const order = createHash("sha256").update(ring.join()).digest("hex");
    expect(order).toBe("aa7cfa2c4f32ed32fbfe55cb594366b9acac721045a5816ea44ac24be830c5da");
  });

  it("has every slot, also of a salt that leaves the first one in its place", () => {
    expect(weightsOfRing(allocated("salt-55", { a: 10_000 }))).toEqual({ a: 10_000 });
  });

  it("is worked out once, and kept for the last experiments only", async () => {
    vi.resetModules();
    const fresh = await import("../../src/experiments/slot-ring.js");
    /** Whether the ring of `salt` was known: what is known is not hashed again. */
    const isKept = (salt: string): boolean => {
      hashed.mockClear();
      fresh.allocated(salt, {});
      return hashed.mock.calls.length === 0;
    };

    for (let at = 0; at < 64; at += 1) expect(isKept(`salt-${String(at)}`)).toBe(false);
    expect(isKept("salt-0")).toBe(true);
    // one more than the process keeps: it starts anew
    expect(isKept("salt-64")).toBe(false);
    expect(isKept("salt-64")).toBe(true);
    expect(isKept("salt-0")).toBe(false);
  });
});

describe("the refusals of weights", () => {
  it("say what is wrong and with which variant", () => {
    const nine = Object.fromEntries(Array.from({ length: 9 }, (_, at) => [`v${String(at)}`, 10]));
    expect(problemsOfWeights(nine)).toEqual([
      {
        code: "experiment.too-many-variants",
        message: "an experiment has at most 8 variants, got 9",
      },
    ]);
    for (const bps of [10_010, -10, 15, Number.NaN])
      expect(problemsOfWeights({ a: bps })).toEqual([
        {
          code: "experiment.invalid-weights",
          message: `the weight of "a" is ${String(bps)}: a whole number of basis points from 0 to 10000, in steps of 10`,
        },
      ]);
  });

  it("name the slots control has left when a variant wants more", () => {
    const ring = allocated("salt-1", { a: 9_950 });

    expect(() => reweighted(ring, "salt-1", { b: 100 })).toThrow(
      new RangeError('"b" wants 10 more slots, control has 5'),
    );
  });
});
