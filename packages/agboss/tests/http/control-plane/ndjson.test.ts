/**
 * #1626: the JSON-lines stream never waits for a reader that has gone or stopped: it ends at the hang-up, and at a minute of
 * nothing taken (on the application's clock), so a handler is never pinned for ever.
 */
import { EventEmitter } from "node:events";
import type { ServerResponse } from "node:http";
import { describe, expect, it, vi } from "vitest";
import { streamOf, wasStreamFailure } from "../../../src/http/control-plane/ndjson.js";
import { seconds } from "../../../src/units/index.js";
import { VirtualClock } from "../../../src/testing/index.js";

/** A response whose socket asks to be waited for at its `blockedAt`th write (any other is taken at once). */
class FakeResponse extends EventEmitter {
  headersSent = false;
  destroyed = false;
  ended = false;
  status = 0;
  headers: Record<string, string> = {};
  readonly lines: string[] = [];
  constructor(private readonly blockedAt: number) {
    super();
  }
  writeHead(status: number, headers: Record<string, string> = {}): this {
    this.status = status;
    this.headers = headers;
    this.headersSent = true;
    return this;
  }
  write(bytes: unknown): boolean {
    // a string that waits for the socket can wait for ever on Node 24 (#1252)
    if (!Buffer.isBuffer(bytes)) throw new TypeError("a write that waits for drain is bytes");
    this.lines.push(bytes.toString("utf8"));
    return this.lines.length !== this.blockedAt;
  }
  end(): void {
    this.ended = true;
  }
  destroy(): void {
    this.destroyed = true;
    this.emit("close");
  }
}

const asResponse = (fake: FakeResponse): ServerResponse => fake as never;

describe("#1626: streamOf", () => {
  it("writes each line as the producer makes it, with the status of the first, and ends", async () => {
    const fake = new FakeResponse(0);
    await streamOf(asResponse(fake), new VirtualClock(), async (write) => {
      await write({ a: 1 });
      await write('{"b":2}');
    });
    expect([fake.status, fake.lines, fake.ended]).toEqual([200, ['{"a":1}\n', '{"b":2}\n'], true]);
    expect(wasStreamFailure(fake)).toBe(false);
  });

  it("answers 200 with no lines for a producer that has none", async () => {
    const fake = new FakeResponse(0);
    await streamOf(asResponse(fake), new VirtualClock(), () => Promise.resolve());
    expect([fake.status, fake.lines, fake.ended]).toEqual([200, [], true]);
    expect(fake.headers).toStrictEqual({ "content-type": "application/x-ndjson" });
  });

  it("is a refusal, not a stream, when the producer fails before its first line", async () => {
    const fake = new FakeResponse(0);
    await expect(
      streamOf(asResponse(fake), new VirtualClock(), () => Promise.reject(new Error("db"))),
    ).rejects.toThrow("db");
    expect(fake.headersSent).toBe(false);
  });

  it("ends a stream that fails after its first line with a line that says so, naming nothing", async () => {
    const fake = new FakeResponse(0);
    await streamOf(asResponse(fake), new VirtualClock(), async (write) => {
      await write({ a: 1 });
      throw new Error("db password");
    });
    expect(fake.lines).toEqual(['{"a":1}\n', '{"kind":"error","code":"control.stream-failed"}\n']);
    expect([fake.ended, wasStreamFailure(fake)]).toEqual([true, true]);
  });

  it("waits for a reader that drains, and goes on", async () => {
    const clock = new VirtualClock();
    const sleepSpy = vi.spyOn(clock, "sleep");
    const fake = new FakeResponse(1);
    const done = streamOf(asResponse(fake), clock, async (write) => {
      await write("one");
      await write("two");
    });
    fake.emit("drain");
    await done;
    expect(fake.lines).toEqual(["one\n", "two\n"]);
    expect(fake.listenerCount("drain")).toBe(0);
    expect(fake.listenerCount("close")).toBe(0);
    expect(sleepSpy.mock.calls[0]?.[1]?.aborted).toBe(true);
  });

  it("is let go of when the reader hangs up while the stream waits for it", async () => {
    const fake = new FakeResponse(1);
    const done = streamOf(asResponse(fake), new VirtualClock(), async (write) => {
      await write("one");
      await write("two");
    });
    fake.emit("close");
    await done;
    expect([fake.destroyed, fake.ended, wasStreamFailure(fake)]).toEqual([true, false, true]);
    expect(fake.lines).toEqual(["one\n"]);
    expect(fake.listenerCount("drain")).toBe(0);
  });

  it("is let go of when the reader takes nothing for a minute on the clock, not before", async () => {
    const clock = new VirtualClock();
    const fake = new FakeResponse(1);
    const done = streamOf(asResponse(fake), clock, async (write) => {
      await write("one");
      await write("two");
    });
    await clock.advance(seconds(59));
    expect(fake.destroyed).toBe(false);
    await clock.advance(seconds(1));
    await done;
    expect([fake.destroyed, wasStreamFailure(fake)]).toEqual([true, true]);
  });

  it("stops a producer that writes to a socket that is gone", async () => {
    const fake = new FakeResponse(0);
    let wrote = 0;
    await streamOf(asResponse(fake), new VirtualClock(), async (write) => {
      await write("one");
      fake.destroyed = true;
      wrote += 1;
      await write("two");
      wrote += 1;
    });
    expect([wrote, fake.lines]).toEqual([1, ["one\n"]]);
  });
});
