/**
 * Review 0.1.4 (PR 1774, C6): what the masker keeps for a project's detector is bounded — a run with no whitespace never
 * grows the buffer past `WINDOW_CAP` (it is `MASK_FAILED`, and sticky), and the work per appended chunk does not grow with
 * the text said: the search for a cut is not repeated over the whole buffer on every token.
 */
import { describe, expect, it } from "vitest";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { LOOKAHEAD, WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { asFixture } from "../helpers/as-fixture.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";

/** A compositional mask (upper case) that keeps what it was asked. */
function asked() {
  const lengths: number[] = [];
  const mask = asFixture<ObservabilityMask>({
    text: (text: string) => text,
    isSyncOnly: false,
    maxMatchLength: 1,
    value: (text: string) => {
      lengths.push(text.length);
      return Promise.resolve(text.toUpperCase());
    },
  });
  const out: string[] = [];
  return { lengths, out, masker: new StreamObservabilityMasker(mask, (d) => out.push(d), false) };
}

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

describe("the buffer is bounded", () => {
  it("a 100 KiB token with no whitespace is MASK_FAILED, never raw, the mask is never asked for more than the cap, and what follows is MASK_FAILED too", async () => {
    const { lengths, out, masker } = asked();

    masker.push("x".repeat(100 * 1024));
    await masker.end();

    expect(out).toEqual([MASK_FAILED]);
    expect(Math.max(0, ...lengths)).toBeLessThanOrEqual(WINDOW_CAP);

    masker.push("later words after it. ");
    await masker.end();

    expect(out.slice(1).every((delta) => delta === MASK_FAILED)).toBe(true);
    expect(out.join("").toLowerCase()).not.toContain("xxx");
    expect(out.join("").toLowerCase()).not.toContain("later");
  });

  it("the same token said in small pieces fails at the cap and asks the mask for no more than the cap", async () => {
    const { lengths, out, masker } = asked();

    for (let at = 0; at < 100 * 1024; at += 64) {
      masker.push("x".repeat(64));
      await turn();
    }
    await masker.end();

    expect(out[0]).toBe(MASK_FAILED);
    expect(out.every((delta) => delta === MASK_FAILED)).toBe(true);
    expect(Math.max(0, ...lengths)).toBeLessThanOrEqual(WINDOW_CAP);
  });
});

describe("the work per chunk does not grow with the text", () => {
  it("looking for a cut waits for new text: a long stream said in small tokens asks the mask a few times per lookahead", async () => {
    const { lengths, out, masker } = asked();
    const sentence = "A plain sentence of some words. ";
    const said = sentence.repeat(1500);

    for (let at = 0; at < said.length; at += 4) {
      masker.push(said.slice(at, at + 4));
      await turn();
    }
    await masker.end();

    expect(out.join("")).toBe(said.toUpperCase());
    // a look costs a few asks; one look per LOOKAHEAD of new text, not one per token
    expect(lengths.length).toBeLessThan((said.length / LOOKAHEAD) * 8);
  });
});
