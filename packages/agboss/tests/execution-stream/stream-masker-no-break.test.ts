/** #1613 AC2: a text with no sentence end and no whitespace is still cut at the cap, so the buffer and one detector call stay bounded. */
import { describe, expect, it } from "vitest";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";
import {
  SEGMENT_CAP,
  StreamObservabilityMasker,
} from "../../src/run/stream/stream-observability-masker.js";
import { asFixture } from "../helpers/as-fixture.js";

/** A project's detector: it answers each segment it is asked about with its length. */
const detector = asFixture<ObservabilityMask>({
  text: (text: string) => text,
  value: (text: string) => Promise.resolve(`[${String(text.length)}]`),
});

const settle = async (): Promise<void> => {
  for (let at = 0; at < 20; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
};

function masker() {
  const out: string[] = [];
  return { out, one: new StreamObservabilityMasker(detector, (delta) => out.push(delta), false) };
}

describe("a text without a break (#1613 AC2)", () => {
  it("is cut at the cap: the detector is asked about the cap's worth, not the whole text", async () => {
    const { out, one } = masker();

    one.push("x".repeat(SEGMENT_CAP));
    await settle();

    expect(out).toEqual([`[${String(SEGMENT_CAP)}]`]);
  });

  it("a token of several caps is cut into segments of the cap, the rest waits", async () => {
    const { out, one } = masker();

    one.push("x".repeat(SEGMENT_CAP * 2 + 5));
    await settle();
    expect(out).toEqual([`[${String(SEGMENT_CAP)}]`, `[${String(SEGMENT_CAP)}]`]);
    await one.end();

    expect(out.at(-1)).toBe("[5]");
  });

  it("one a character short of the cap waits", async () => {
    const { out, one } = masker();

    one.push("x".repeat(SEGMENT_CAP - 1));
    await settle();

    expect(out).toEqual([]);
  });

  it("is never cut between the two halves of a surrogate pair", async () => {
    const { out, one } = masker();

    one.push(`${"x".repeat(SEGMENT_CAP - 1)}\u{1F600}${"y".repeat(10)}`);
    await settle();

    expect(out).toEqual([`[${String(SEGMENT_CAP + 1)}]`]);
  });

  it("a surrogate pair's first half at the cap waits for the second", async () => {
    const { out, one } = masker();

    one.push(`${"x".repeat(SEGMENT_CAP - 1)}\u{1F600}`.slice(0, SEGMENT_CAP));
    await settle();
    expect(out).toEqual([]);
    one.push("\u{1F600}".slice(1));
    await settle();

    expect(out).toEqual([`[${String(SEGMENT_CAP + 1)}]`]);
  });
});
