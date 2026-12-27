/**
 * Unit tests for `IdleLimit` and `linesOf` (`src/operator/remote-lines.ts`): idle abort, reset on
 * activity, external abort signal, release clearing timer, UTF-8 streaming across chunk boundaries,
 * final unterminated line, and line-length bounds on both buffered and completed lines.
 */
import { afterEach, describe, expect, it, vi } from "vitest";
import { IdleLimit, LineTooLongError, linesOf } from "../../src/operator/remote-lines.js";

afterEach(() => {
  vi.useRealTimers();
});

const responseOf = (chunks: readonly (Uint8Array | string)[]): Response =>
  new Response(
    new ReadableStream<Uint8Array>({
      start(controller) {
        const encoder = new TextEncoder();
        for (const chunk of chunks) {
          controller.enqueue(typeof chunk === "string" ? encoder.encode(chunk) : chunk);
        }
        controller.close();
      },
    }),
  );

const collect = async (gen: AsyncGenerator<string>): Promise<string[]> => {
  const out: string[] = [];
  for await (const line of gen) out.push(line);
  return out;
};

describe("IdleLimit", () => {
  it("starts the idle timer upon construction without requiring touch()", () => {
    vi.useFakeTimers();
    const idle = new IdleLimit(100);
    vi.advanceTimersByTime(99);
    expect(idle.signal.aborted).toBe(false);
    vi.advanceTimersByTime(1);
    expect(idle.signal.aborted).toBe(true);
    idle.release();
  });

  it("aborts after limitMs of silence, and touch() resets the timer", () => {
    vi.useFakeTimers();
    const idle = new IdleLimit(100);
    expect(idle.signal.aborted).toBe(false);

    vi.advanceTimersByTime(60);
    idle.touch();
    vi.advanceTimersByTime(60);
    expect(idle.signal.aborted).toBe(false);

    vi.advanceTimersByTime(40);
    expect(idle.signal.aborted).toBe(true);
    idle.release();
  });

  it("aborts when the caller stop signal aborts, and release() cancels the idle timer", () => {
    vi.useFakeTimers();
    const stop = new AbortController();
    const idle = new IdleLimit(100, stop.signal);
    expect(idle.signal.aborted).toBe(false);

    idle.release();
    vi.advanceTimersByTime(200);
    expect(idle.signal.aborted).toBe(false);

    stop.abort();
    expect(idle.signal.aborted).toBe(true);
  });
});

describe("linesOf", () => {
  it("yields complete lines and a trailing unterminated line, decoding split UTF-8 characters", async () => {
    vi.useFakeTimers();
    const idle = new IdleLimit(100);
    const [e0 = 0, e1 = 0, e2 = 0] = new TextEncoder().encode("€");
    const response = responseOf([
      new Uint8Array([...new TextEncoder().encode("a"), e0]),
      new Uint8Array([e1, e2, ...new TextEncoder().encode("\nb")]),
    ]);

    const seen: string[] = [];
    const reader = linesOf(response, idle, 10);
    const first = await reader.next();
    expect(first.value).toBe("a€");
    seen.push(String(first.value));
    vi.advanceTimersByTime(60);
    const second = await reader.next();
    expect(second.value).toBe("b");
    seen.push(String(second.value));
    const done = await reader.next();
    expect(done.done).toBe(true);
    expect(seen).toEqual(["a€", "b"]);
    idle.release();
  });

  it("omits a trailing empty string after a final newline and touches the idle timer per chunk", async () => {
    vi.useFakeTimers();
    const idle = new IdleLimit(100);
    const touch = vi.spyOn(idle, "touch");
    const response = responseOf(["one\n", "two\n"]);

    expect(await collect(linesOf(response, idle, 3))).toEqual(["one", "two"]);
    expect(touch).toHaveBeenCalledTimes(2);
    idle.release();
  });

  it("accepts a line of exactly maxLength and rejects an unterminated line longer than maxLength", async () => {
    const idle = new IdleLimit(1000);
    await expect(collect(linesOf(responseOf(["12345"]), idle, 5))).resolves.toEqual(["12345"]);
    await expect(collect(linesOf(responseOf(["123456"]), idle, 5))).rejects.toBeInstanceOf(
      LineTooLongError,
    );
    // Incomplete trailing UTF-8 sequence flushes to a replacement char, pushing last past maxLength
    const trailingIncomplete = new Uint8Array([...new TextEncoder().encode("12345"), 0xe2]);
    await expect(
      collect(linesOf(responseOf([trailingIncomplete]), idle, 5)),
    ).rejects.toBeInstanceOf(LineTooLongError);
    // Must throw on buffered rest before pulling a second chunk
    let pulledSecond = false;
    const chunks = ["123456", "\n"];
    let idx = 0;
    const response = new Response(
      new ReadableStream<Uint8Array>(
        {
          pull(controller) {
            const next = chunks[idx++];
            if (idx === 2) pulledSecond = true;
            if (next === undefined) controller.close();
            else controller.enqueue(new TextEncoder().encode(next));
          },
        },
        new CountQueuingStrategy({ highWaterMark: 0 }),
      ),
    );
    await expect(collect(linesOf(response, idle, 5))).rejects.toBeInstanceOf(LineTooLongError);
    expect(pulledSecond).toBe(false);
    idle.release();
  });

  it("rejects a newline-terminated line longer than maxLength arriving in a single chunk", async () => {
    const idle = new IdleLimit(1000);
    await expect(collect(linesOf(responseOf(["123456\n"]), idle, 5))).rejects.toBeInstanceOf(
      LineTooLongError,
    );
    idle.release();
  });
});
