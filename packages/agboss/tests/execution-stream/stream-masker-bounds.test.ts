/**
 * Review 0.1.4 (PR 1774, C6): what the masker keeps for a project's detector is bounded — a text no cut is
 * proven in never grows the buffer past `WINDOW_CAP` (it is `MASK_FAILED`, and sticky), and the work per appended chunk does not grow with
 * the text said: the search for a cut is not repeated over the whole buffer on every token.
 */
import { describe, expect, it } from "vitest";
import { MASK_FAILED } from "../../src/pii/detector-timeout.js";
import { LOOKAHEAD, WINDOW_CAP } from "../../src/run/stream/stream-mask-window.js";
import { StreamObservabilityMasker } from "../../src/run/stream/stream-observability-masker.js";
import { asFixture } from "../helpers/as-fixture.js";
import type { ObservabilityMask } from "../../src/pii/observability-mask.js";

/** A compositional mask (upper case) that keeps what it was asked. */
function asked(shown: (text: string) => string = (text) => text.toUpperCase()) {
  const lengths: number[] = [];
  const mask = asFixture<ObservabilityMask>({
    text: (text: string) => text,
    isSyncOnly: false,
    maxMatchLength: 1,
    value: (text: string) => {
      lengths.push(text.length);
      return Promise.resolve(shown(text));
    },
  });
  const out: string[] = [];
  return { lengths, out, masker: new StreamObservabilityMasker(mask, (d) => out.push(d), false) };
}

const turn = (): Promise<void> => new Promise<void>((resolve) => setImmediate(resolve));

describe("the buffer is bounded", () => {
  it.each([
    ["at once", 100 * 1024],
    ["in small pieces", 64],
  ])(
    "a 100 KiB token with no whitespace, said %s, is shown masked, the mask asked for a window behind the one shown before it at most",
    async (_name, size) => {
      const { lengths, out, masker } = asked();

      for (let at = 0; at < 100 * 1024; at += size) {
        masker.push("x".repeat(size));
        await turn();
      }
      await masker.end();

      expect(out.join("")).toBe("X".repeat(100 * 1024));
      expect(Math.max(0, ...lengths)).toBeLessThanOrEqual(2 * WINDOW_CAP);
    },
  );

  it.each([
    ["at once", 100 * 1024],
    ["in small pieces", 64],
  ])(
    "a text no cut is proven in, said %s, is MASK_FAILED at the cap, never raw, and so is what follows",
    async (_name, size) => {
      // what it says of a text depends on the whole of it: two halves never read as the whole
      const { lengths, out, masker } = asked((text) => `[${String(text.length)}]`);

      for (let at = 0; at < 100 * 1024; at += size) {
        masker.push("x".repeat(size));
        await turn();
      }
      masker.push("later words after it. ");
      await masker.end();

      expect(out[0]).toBe(MASK_FAILED);
      expect(out.every((delta) => delta === MASK_FAILED)).toBe(true);
      expect(Math.max(0, ...lengths)).toBeLessThanOrEqual(WINDOW_CAP);
    },
  );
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

  it("looks for a cut half as often after each look that proved none, up to a segment's length", async () => {
    const { lengths, masker } = asked((text) => `[${String(text.length)}]`);
    const said = "a few words ".repeat(1200);

    for (let at = 0; at < said.length; at += 8) {
      masker.push(said.slice(at, at + 8));
      await turn();
    }

    // a look for each 128 characters would ask over a thousand times
    expect(lengths.length).toBeLessThan(90);
    await masker.end();
  });

  it("coalesces synchronous pushes into a single look", async () => {
    const { lengths, masker } = asked((text) => `[${String(text.length)}]`);
    const chunk = "a few words. ".repeat(12);

    for (let index = 0; index < 10; index += 1) masker.push(chunk);
    await masker.end();

    // one look (at most 11 asks) plus the final ask at end(), not ten looks
    expect(lengths.length).toBeLessThanOrEqual(12);
  });

  it("masks text arriving past WINDOW_CAP at end() in windows, never whole", async () => {
    const { lengths, out, masker } = asked();

    const ending = masker.end();
    masker.push("x".repeat(WINDOW_CAP + 200));
    await ending;
    await masker.end();

    expect(out.join("")).toBe("X".repeat(WINDOW_CAP + 200));
    expect(lengths[0]).toBe(WINDOW_CAP);
    expect(lengths.length).toBeGreaterThan(1);
  });
});
