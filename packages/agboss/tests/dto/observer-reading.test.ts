import { describe, expect, it } from "vitest";
import { CIRCULAR, MAX_OBJECTS, Reading, TOO_DEEP } from "../../src/dto/observer-reading.js";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";

/** Builds a chain of `depth` nested objects from outermost to innermost. */
function nested(depth: number): { value: object } {
  const leaf = { value: "leaf" };
  let node: Record<string, unknown> = leaf;
  for (let level = 1; level < depth; level += 1) node = { next: node };
  return node as unknown as { value: object };
}

function readDepth(value: unknown, reading: Reading): unknown {
  if (typeof value !== "object" || value === null) return value;
  return reading.of(value, () => {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = readDepth(item, reading);
    return out;
  });
}

function* walkDepth(value: unknown, reading: Reading): Generator<string, unknown, string> {
  if (typeof value !== "object" || value === null) return value;
  return yield* reading.walk(value, function* () {
    const out: Record<string, unknown> = {};
    for (const [key, item] of Object.entries(value)) out[key] = yield* walkDepth(item, reading);
    return out;
  });
}

function drainWalk(gen: Generator<string, unknown, string>): unknown {
  let step = gen.next();
  while (!step.done) step = gen.next(step.value);
  return step.value;
}

describe("Reading", () => {
  it("caches a finished object copy so shared references are read only once in of and walk", () => {
    const shared = { a: 1 };

    const ofReading = new Reading();
    let ofReads = 0;
    const first = ofReading.of(shared, () => {
      ofReads += 1;
      return { copied: shared.a };
    });
    const second = ofReading.of(shared, () => {
      ofReads += 1;
      return { copied: 999 };
    });
    expect(ofReads).toBe(1);
    expect(first).toEqual({ copied: 1 });
    expect(second).toBe(first);

    const walkReading = new Reading();
    let walkReads = 0;
    const firstWalk = drainWalk(
      walkReading.walk<string, string>(shared, function* () {
        walkReads += 1;
        return { walked: yield "x" };
      }),
    );
    const secondWalk = drainWalk(
      walkReading.walk<string, string>(shared, function* () {
        walkReads += 1;
        return { walked: yield "other" };
      }),
    );
    expect(walkReads).toBe(1);
    expect(firstWalk).toEqual({ walked: "x" });
    expect(secondWalk).toBe(firstWalk);
  });

  it("marks cycles as [Circular] in both of and walk", () => {
    const self: Record<string, unknown> = { name: "root" };
    self.self = self;

    expect(readDepth(self, new Reading())).toEqual({ name: "root", self: CIRCULAR });
    expect(drainWalk(walkDepth(self, new Reading()))).toEqual({ name: "root", self: CIRCULAR });
  });

  it("stops reading past depth 64 with exact [too deep] sentinel", () => {
    expect(TOO_DEEP).toBe("[too deep]");

    // 65 nested objects: entering the 65th sees open.size === 64 (still allowed); the 66th sees 65 (> 64)
    const chain = nested(66);
    const shown = readDepth(chain, new Reading());
    const walked = drainWalk(walkDepth(chain, new Reading()));

    for (const root of [shown, walked]) {
      let cursor = root as Record<string, unknown>;
      for (let level = 0; level < 64; level += 1) {
        expect(cursor).not.toBe(TOO_DEEP);
        cursor = cursor.next as Record<string, unknown>;
      }
      expect(cursor).not.toBe(TOO_DEEP);
      expect(cursor.next).toBe(TOO_DEEP);
    }
  });

  it("allows exactly MAX_OBJECTS distinct objects and marks subsequent ones as MASK_FAILED", () => {
    const reading = new Reading();
    for (let index = 0; index < MAX_OBJECTS; index += 1) {
      const value = reading.of({}, () => index);
      expect(value).toBe(index);
    }
    expect(reading.of({}, () => "past")).toBe(MASK_FAILED);

    const walkReading = new Reading();
    for (let index = 0; index < MAX_OBJECTS; index += 1) {
      const value = drainWalk(
        walkReading.walk<string, string>({}, function* () {
          return yield String(index);
        }),
      );
      expect(value).toBe(String(index));
    }
    expect(
      drainWalk(
        walkReading.walk<string, string>({}, function* () {
          return yield "past";
        }),
      ),
    ).toBe(MASK_FAILED);
  });
});
