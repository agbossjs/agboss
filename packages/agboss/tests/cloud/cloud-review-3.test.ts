/**
 * #1618 third review: `bytesUpTo` reads a body up to a bound and one byte more — exactly that much, whatever its
 * chunks — and stops reading there, the rest of the body never pulled.
 */
import { describe, expect, it } from "vitest";
import { bytesUpTo, bytesWithin } from "../../src/cloud/bounded-body.js";

/** A body of `chunks` chunks of `size` bytes each (`chunks` Infinity: endless), counting what was pulled. */
function countedBody(chunks: number, size: number) {
  const state = { pulled: 0, cancelled: false };
  const body = new ReadableStream<Uint8Array>({
    pull(controller) {
      if (state.pulled >= chunks) {
        controller.close();
        return;
      }
      state.pulled += 1;
      controller.enqueue(new Uint8Array(size).fill(state.pulled));
    },
    cancel() {
      state.cancelled = true;
    },
  });
  return { response: new Response(body), state };
}

describe("#1618 review 3: a body read up to a bound", () => {
  it("a body past the bound gives the bound and one byte, cut inside the chunk that crossed it", async () => {
    const { response, state } = countedBody(100, 10);

    const bytes = await bytesUpTo(response, 25);

    expect([...bytes]).toEqual([
      ...Array<number>(10).fill(1),
      ...Array<number>(10).fill(2),
      3,
      3,
      3,
      3,
      3,
      3,
    ]);
    expect(state.pulled).toBeLessThanOrEqual(4);
    await Promise.resolve();
    expect(state.cancelled).toBe(true);
  });

  it("an endless body is read no further than the bound", async () => {
    const { response, state } = countedBody(Infinity, 1000);

    const bytes = await bytesUpTo(response, 2500);

    expect(bytes.byteLength).toBe(2501);
    expect(state.pulled).toBeLessThanOrEqual(4);
  });

  it("a body within the bound is read whole, and its stream is not cancelled", async () => {
    const { response, state } = countedBody(3, 10);

    const bytes = await bytesUpTo(response, 30);

    expect(bytes.byteLength).toBe(30);
    expect(state.cancelled).toBe(false);
    expect(await bytesWithin(new Response("abc"), 3)).toEqual(new TextEncoder().encode("abc"));
    expect(await bytesWithin(new Response("abcd"), 3)).toBeUndefined();
  });
});
