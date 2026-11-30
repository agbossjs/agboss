/**
 * #1356 (shard `assembly-options`): the allowlists of `option-keys.ts` — which keys moved into a nested bag, what
 * is recorded of the options a decorator was given, and which values count as a bag of options.
 */
import { describe, expect, it } from "vitest";
import {
  isBag,
  optionKeys,
  recordedOptionsOf,
  recordOptionKeys,
} from "../../src/components/option-keys.js";

const INNER = optionKeys<{ x?: 1; moved?: 1 }>()(["x", "moved"]);
const OUTER = optionKeys<{ bag?: 1; moved?: 1; top?: 1 }>()(["bag", "moved", "top"], {
  bag: INNER,
});
const MOVING = optionKeys<{ bag?: 1; top?: 1 }>()(["bag", "top"], { bag: INNER });

const recordedOf = (options: unknown, allow = MOVING) => {
  const target = {};
  recordOptionKeys(target, "D", options, allow);
  return recordedOptionsOf(target);
};

describe("optionKeys: nested bags", () => {
  it("lists the keys of a nested bag that the decorator itself does not take as moved into it", () => {
    expect([...MOVING.moved]).toEqual([
      ["x", "bag"],
      ["moved", "bag"],
    ]);
    expect([...MOVING.nested.keys()]).toEqual(["bag"]);
    expect([...MOVING.keys]).toEqual(["bag", "top"]);
  });

  it("does not call a key moved when the decorator takes it too", () => {
    expect([...OUTER.moved]).toEqual([["x", "bag"]]);
  });

  it("leaves out a bag given as undefined", () => {
    const list = optionKeys<{ bag?: 1; top?: 1 }>()(["bag", "top"], { bag: undefined });
    expect(list.nested.size).toBe(0);
    expect(list.moved.size).toBe(0);
    expect([...list.keys]).toEqual(["bag", "top"]);
  });

  it("has no nested bag and no moved key when none is given", () => {
    const list = optionKeys<{ a?: 1 }>()(["a"]);
    expect(list.nested.size).toBe(0);
    expect(list.moved.size).toBe(0);
  });
});

describe("recordOptionKeys", () => {
  it("records, per key it does not take, its path, its key and the keys that were allowed", () => {
    expect(recordedOf({ top: 1, bogus: 1 })).toStrictEqual([
      {
        decorator: "D",
        options: { top: 1, bogus: 1 },
        unknown: [{ path: "bogus", key: "bogus", allowed: ["bag", "top"] }],
      },
    ]);
  });

  it("says in which bag a stray key of the top is a key that moved, and only there", () => {
    const [first] = recordedOf({ bag: { moved: 1, nope: 2, x: 3 }, x: 1 });
    expect(first?.unknown).toStrictEqual([
      { path: "bag.nope", key: "nope", bag: "bag", allowed: ["x", "moved"] },
      { path: "x", key: "x", allowed: ["bag", "top"], belongsIn: "bag" },
    ]);
  });

  it("gives a key of a bag no belongsIn, even when the bag's decorator knows it as moved", () => {
    const deeper = optionKeys<{ z?: 1 }>()(["z"]);
    const middle = optionKeys<{ a?: 1; deeper?: 1 }>()(["a", "deeper"], { deeper });
    expect([...middle.moved]).toEqual([["z", "deeper"]]);
    const outer = optionKeys<{ inner?: 1 }>()(["inner"], { inner: middle });

    const [first] = recordedOf({ inner: { z: 1, stray: 1 } }, outer);

    expect(first?.unknown).toStrictEqual([
      { path: "inner.z", key: "z", bag: "inner", allowed: ["a", "deeper"] },
      { path: "inner.stray", key: "stray", bag: "inner", allowed: ["a", "deeper"] },
    ]);
  });

  it("ignores a key whose value is undefined, and a nested key whose bag is not an object", () => {
    expect(recordedOf({ bogus: undefined, bag: undefined })[0]?.unknown).toStrictEqual([]);
    expect(recordedOf({ bag: 5 })[0]?.unknown).toStrictEqual([]);
    expect(recordedOf({ bag: null })[0]?.unknown).toStrictEqual([]);
    expect(recordedOf({ bag: [{ nope: 1 }] })[0]?.unknown).toStrictEqual([]);
  });

  it("records no key of options that are no bag, and still records the call", () => {
    for (const options of [undefined, null, "text", 7, [{ bogus: 1 }], () => undefined]) {
      expect(recordedOf(options)[0]?.unknown).toStrictEqual([]);
      expect(recordedOf(options)[0]?.options).toBe(options);
    }
  });

  it("keeps what each decorator of one class recorded, in order", () => {
    const target = {};
    recordOptionKeys(target, "First", { a: 1 }, MOVING);
    recordOptionKeys(target, "Second", { b: 1 }, MOVING);
    expect(recordedOptionsOf(target).map((one) => one.decorator)).toEqual(["First", "Second"]);
    expect(recordedOptionsOf({})).toEqual([]);
  });
});

describe("isBag", () => {
  it("is an object that is neither null nor a list", () => {
    expect(isBag({})).toBe(true);
    expect(isBag(Object.create(null))).toBe(true);
    for (const value of [null, undefined, [], [1], "a", 1, true, () => undefined, Symbol("s")])
      expect(isBag(value)).toBe(false);
  });
});
