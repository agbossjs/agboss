/**
 * Review 0.1.4 (PR 1774, the spec owner's answer (c)): a project detector with no `maxMatchLength` holds the attempt's text until
 * its end (one mask of the whole, `MASK_FAILED` past 16 KiB, sticky); with a bound for every detector the newest
 * `max(128, bound)` characters wait and the text before them is shown as it is proven.
 */
import { describe, expect, it } from "vitest";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";
import { LOOKAHEAD, WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { asFixture } from "../helpers/as-fixture.js";

function rig(maxMatchLength?: number) {
  const asks: string[] = [];
  const mask = asFixture<ObservabilityMask>({
    text: (text: string) => text,
    isSyncOnly: false,
    ...(maxMatchLength === undefined ? {} : { maxMatchLength }),
    value: (text: string) => {
      asks.push(text);
      return Promise.resolve(text.toUpperCase());
    },
  });
  const out: string[] = [];
  return { asks, out, masker: new StreamObservabilityMasker(mask, (d) => out.push(d), false) };
}

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));
const sentences = (count: number): string => "A plain sentence of some words. ".repeat(count);

describe("a detector with no declared bound: the text is held until the end", () => {
  it("nothing is shown while it is said, and the end masks the whole once", async () => {
    const { asks, out, masker } = rig();
    const said = sentences(60);

    for (let at = 0; at < said.length; at += 16) {
      masker.push(said.slice(at, at + 16));
      await turn();
    }
    expect(out).toEqual([]);
    expect(asks).toEqual([]);
    await masker.end();

    expect(out).toEqual([said.toUpperCase()]);
    expect(asks).toEqual([said]);
  });

  it("past the 16 KiB cap it is MASK_FAILED, never raw, and what is said after it is MASK_FAILED too", async () => {
    const { out, masker } = rig();
    const said = sentences(Math.ceil(WINDOW_CAP / 32) + 20);

    for (let at = 0; at < said.length; at += 64) {
      masker.push(said.slice(at, at + 64));
      await turn();
    }
    masker.push("after the failure. ");
    await masker.end();

    expect(out[0]).toBe(MASK_FAILED);
    expect(out.every((delta) => delta === MASK_FAILED)).toBe(true);
    expect(out.join("").toLowerCase()).not.toContain("sentence");
    expect(out.join("").toLowerCase()).not.toContain("after");
  });
});

describe("every detector declares a bound: the newest max(128, bound) characters wait", () => {
  it("the cut is shown only once at least the bound waits behind it", async () => {
    const small = rig(10);
    const large = rig(600);
    const text = `First. ${"x ".repeat(150)}`;

    small.masker.push(text);
    large.masker.push(text);
    await turn();

    // 300 characters wait behind "First. ": enough for 128, not for 600
    expect(small.out).toEqual(["FIRST. "]);
    expect(large.out).toEqual([]);
    await large.masker.end();
    expect(large.out).toEqual([text.toUpperCase()]);
  });

  it("a bound below the lookahead still holds back the lookahead", async () => {
    const { out, masker } = rig(1);
    const text = `First. ${"x ".repeat(LOOKAHEAD / 2 - 3)}`;

    masker.push(text);
    await turn();

    // fewer than LOOKAHEAD characters wait behind the sentence end
    expect(out).toEqual([]);
  });
});
