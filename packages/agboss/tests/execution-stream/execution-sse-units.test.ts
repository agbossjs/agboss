/** #1613 AC3: the pieces of the server-sent events' wire, each on its own: the cursor, the refusals, the frames, the open of a stream. */
import { EventEmitter } from "node:events";
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { ValidationError } from "../../src/core/error-families/effect-errors.js";
import { ExecutionError } from "../../src/core/error-families/run-errors.js";
import { invalidDto } from "../../src/dto/errors.js";
import {
  cursorOf,
  errorFrameOf,
  eventsOf,
  frameOf,
  framesOf,
  openedSse,
  refusalOf,
  sseHeaders,
  SSE_OPEN_GRACE,
} from "../../src/http/execution-sse-frames.js";
import { executionSseResponse, writeExecutionSse } from "../../src/http/execution-sse-serve.js";
import { drainStreams, SSE_CLOSE_GRACE } from "../../src/http/stream-drain.js";
import { VirtualClock } from "../../src/testing/clock.js";
import { delta, TREE } from "../../src/testing/contracts/execution-stream-data.js";
import { seconds } from "../../src/units/index.js";
import type { SequencedExecutionEvent } from "../../src/infrastructure/execution-stream.repository.js";
import { asFixture } from "../helpers/as-fixture.js";

const event = (sequence: number): SequencedExecutionEvent => ({ ...delta(TREE, "x"), sequence });

/** An async iterator of the events given, that remembers that it was returned. */
function iteratorOf(events: readonly SequencedExecutionEvent[]) {
  let at = 0;
  const state = { returned: false };
  const iterator: AsyncIterator<SequencedExecutionEvent> = {
    next: () => {
      const value = events[at];
      at += 1;
      return Promise.resolve(
        value === undefined
          ? { done: true as const, value: undefined }
          : { done: false as const, value },
      );
    },
    return: () => {
      state.returned = true;
      return Promise.resolve({ done: true as const, value: undefined });
    },
  };
  return { iterator, state };
}

describe("the wire of the stream (#1613 AC3)", () => {
  it("the headers of an opened stream say text/event-stream, no cache, keep-alive and no buffering", () => {
    expect(sseHeaders()).toEqual({
      "content-type": "text/event-stream; charset=utf-8",
      "cache-control": "no-cache, no-transform",
      connection: "keep-alive",
      "x-accel-buffering": "no",
    });
  });

  it("a frame is the cursor, the kind and the event; an error frame is the code alone", () => {
    expect(frameOf(event(7))).toBe(
      `id: 7\nevent: text-delta\ndata: ${JSON.stringify(event(7))}\n\n`,
    );
    expect(errorFrameOf(new Error("secret"))).toBe(
      'event: error\ndata: {"code":"execution.stream-failed"}\n\n',
    );
    expect(errorFrameOf({ code: 5 })).toBe(
      'event: error\ndata: {"code":"execution.stream-failed"}\n\n',
    );
    expect(errorFrameOf("text")).toBe('event: error\ndata: {"code":"execution.stream-failed"}\n\n');
    expect(errorFrameOf(null)).toBe('event: error\ndata: {"code":"execution.stream-failed"}\n\n');
    expect(errorFrameOf({ code: "execution.erased" })).toBe(
      'event: error\ndata: {"code":"execution.erased"}\n\n',
    );
  });

  it("an error is a refusal by its kind: unknown 404, another owner's 403, erased 410, a missing tenant or a bad argument 400, any other none", () => {
    const tenant = new ValidationError.TenantRequired({ operation: "watchExecution", help: "h" });
    const dto = invalidDto({
      dto: "WatchExecutionOptions",
      issues: [{ path: "afterSequence", reason: "r" }],
    });

    expect(refusalOf(new ExecutionError.UnknownExecution({ message: "m" }))).toEqual({
      status: 404,
      body: '{"code":"execution.unknown-execution"}',
    });
    expect(refusalOf(new ExecutionError.ThreadOwnerMismatch({ message: "m" }))).toEqual({
      status: 403,
      body: '{"code":"execution.thread-owner-mismatch"}',
    });
    expect(refusalOf(new ExecutionError.Erased({}))).toEqual({
      status: 410,
      body: '{"code":"execution.erased"}',
    });
    expect(refusalOf(tenant)).toEqual({
      status: 400,
      body: '{"code":"validation.tenant-required"}',
    });
    expect(refusalOf(dto)).toEqual({ status: 400, body: '{"code":"validation.dto-invalid"}' });
    expect(refusalOf(new Error("bug"))).toBeUndefined();
    expect(refusalOf("text")).toBeUndefined();
  });

  it("the cursor is the option, else the header's whole number; no header, an empty one: none; anything else is a 400", () => {
    const refused = { status: 400, body: '{"code":"validation.dto-invalid"}' };

    expect(cursorOf({ afterSequence: 4 }, "9")).toBe(4);
    expect(cursorOf({ afterSequence: 0 }, "9")).toBe(0);
    expect(cursorOf({}, undefined)).toBeUndefined();
    expect(cursorOf({}, "")).toBeUndefined();
    expect(cursorOf({}, "0")).toBe(0);
    expect(cursorOf({}, "12")).toBe(12);
    expect(cursorOf({}, "123456789012345")).toBe(123_456_789_012_345);
    for (const bad of ["x12", "12x", "-1", "1.5", "1234567890123456", " 12", "12 "])
      expect(cursorOf({}, bad), bad).toEqual(refused);
  });

  it("the watch is asked with what the options name and nothing else: the view defaults to the client's", () => {
    const asked: unknown[] = [];
    const app = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (...args: unknown[]) => {
        asked.push(args);
        return { [Symbol.asyncIterator]: () => iteratorOf([]).iterator };
      },
    });
    const signal = new AbortController().signal;

    eventsOf(app, "root-1", {}, { afterSequence: undefined, signal });
    eventsOf(
      app,
      "root-1",
      { tenantId: "acme", ownerId: "u1", view: "operator" },
      { afterSequence: 3, signal },
    );

    expect(asked).toStrictEqual([
      ["root-1", { view: "client", signal }],
      ["root-1", { tenantId: "acme", ownerId: "u1", afterSequence: 3, view: "operator", signal }],
    ]);
  });
});

describe("the open of a stream (#1613 AC3)", () => {
  it("a stream that is refused at once is a refusal; any other failure of it is thrown", async () => {
    const clock = new VirtualClock();
    const refused = {
      next: () => Promise.reject(new ExecutionError.UnknownExecution({ message: "m" })),
    };
    const broken = { next: () => Promise.reject(new Error("bug")) };

    expect(
      await openedSse(asFixture<AsyncIterator<SequencedExecutionEvent>>(refused), clock),
    ).toEqual({ refusal: { status: 404, body: '{"code":"execution.unknown-execution"}' } });
    await expect(
      openedSse(asFixture<AsyncIterator<SequencedExecutionEvent>>(broken), clock),
    ).rejects.toThrow("bug");
  });

  it("a stream that answers is open with its first read; one that only waits is open after the grace, on the clock", async () => {
    const clock = new VirtualClock();
    const quick = await openedSse(iteratorOf([event(1)]).iterator, clock);
    const waiting = openedSse({ next: () => new Promise(() => undefined) }, clock);
    let isOpen = false;
    void waiting.then(() => {
      isOpen = true;
    });

    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(isOpen).toBe(false);
    await clock.advance(SSE_OPEN_GRACE);
    await new Promise<void>((resolve) => setImmediate(resolve));

    expect("refusal" in quick).toBe(false);
    expect(isOpen).toBe(true);
  });

  it("the frames: the retry hint, each event, the end of the stream returns the iterator, a failure is a frame, keep-alive when idle", async () => {
    const clock = new VirtualClock();
    const { iterator, state } = iteratorOf([event(1), event(2)]);
    const opened = await openedSse(iterator, clock);
    if ("refusal" in opened) throw new Error("open");

    const frames: string[] = [];
    for await (const frame of framesOf(opened, clock)) frames.push(frame);

    expect(frames).toEqual(["retry: 1000\n\n", frameOf(event(1)), frameOf(event(2))]);
    expect(state.returned).toBe(true);

    const failing = { next: () => Promise.reject(new ExecutionError.Erased({})) };
    expect(
      await openedSse(asFixture<AsyncIterator<SequencedExecutionEvent>>(failing), clock),
    ).toEqual({
      refusal: { status: 410, body: '{"code":"execution.erased"}' },
    });
  });

  it("an idle stream says keep-alive every 15 s, and an error after its start ends it as a frame", async () => {
    const clock = new VirtualClock();
    let fail: (error: unknown) => void = () => undefined;
    let step = 0;
    const iterator: AsyncIterator<SequencedExecutionEvent> = {
      next: () => {
        step += 1;
        if (step === 1) return Promise.resolve({ done: false, value: event(1) });
        return new Promise((_, reject) => {
          fail = reject;
        });
      },
      return: () => Promise.resolve({ done: true, value: undefined }),
    };
    const opened = await openedSse(iterator, clock);
    if ("refusal" in opened) throw new Error("open");
    const frames: string[] = [];
    const reading = (async () => {
      for await (const frame of framesOf(opened, clock)) frames.push(frame);
    })();
    for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));

    await clock.advance(seconds(15));
    for (let at = 0; at < 30; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    fail(new ExecutionError.Erased({}));
    await reading;

    expect(frames).toEqual([
      "retry: 1000\n\n",
      frameOf(event(1)),
      ": keep-alive\n\n",
      'event: error\ndata: {"code":"execution.erased"}\n\n',
    ]);
  });
});

/** A response that remembers what it was given. */
function response() {
  const written: string[] = [];
  const state = { status: 0, headers: {} as Record<string, string> };
  const res = Object.assign(new EventEmitter(), {
    destroyed: false,
    writableEnded: false,
    writableFinished: false,
    destroy: () => {
      res.destroyed = true;
      return res;
    },
    writeHead: (status: number, headers: Record<string, string>) => {
      state.status = status;
      state.headers = headers;
    },
    write: (chunk: Buffer | string) => {
      written.push(chunk.toString());
      return true;
    },
    end: (body?: string) => {
      if (body !== undefined) written.push(body);
    },
  });
  return { res, written, state };
}

describe("serving the stream (#1613 AC3)", () => {
  it("a refusal is JSON; a call that throws at once is a refusal too, any other throw is the caller's", async () => {
    const clock = new VirtualClock();
    const tenant = response();
    const bug = response();
    const needsTenant = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: () => {
        throw new ValidationError.TenantRequired({ operation: "watchExecution", help: "h" });
      },
    });
    const broken = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: () => {
        throw new Error("bug");
      },
    });
    const req = asFixture<IncomingMessage>({ headers: {} });

    await writeExecutionSse(
      needsTenant,
      clock,
      "r",
      req,
      asFixture<ServerResponse>(tenant.res),
      {},
    );
    await expect(
      writeExecutionSse(broken, clock, "r", req, asFixture<ServerResponse>(bug.res), {}),
    ).rejects.toThrow("bug");
    const fetched = await executionSseResponse(
      needsTenant,
      clock,
      "r",
      new Request("http://x/y"),
      {},
    );

    expect(tenant.state).toEqual({
      status: 400,
      headers: { "content-type": "application/json; charset=utf-8" },
    });
    expect(tenant.written).toEqual(['{"code":"validation.tenant-required"}']);
    expect(fetched.status).toBe(400);
    expect(fetched.headers.get("content-type")).toBe("application/json; charset=utf-8");
  });

  it("the watch is aborted when the response closes, and when the stream is over; the listener goes", async () => {
    const clock = new VirtualClock();
    const signals: AbortSignal[] = [];
    const app = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (_id: string, options: { signal: AbortSignal }) => {
        signals.push(options.signal);
        return { [Symbol.asyncIterator]: () => iteratorOf([event(1)]).iterator };
      },
    });
    const first = response();
    const second = response();
    const req = asFixture<IncomingMessage>({ headers: {} });

    const done = writeExecutionSse(app, clock, "r", req, asFixture<ServerResponse>(first.res), {});
    await done;
    const cut = writeExecutionSse(app, clock, "r", req, asFixture<ServerResponse>(second.res), {});
    second.res.emit("close");
    await cut;

    expect(signals.map((signal) => signal.aborted)).toEqual([true, true]);
    expect(first.res.listenerCount("close")).toBe(0);
    expect(second.res.listenerCount("close")).toBe(0);
  });
});

/** A clock that keeps the signal of each wait it was asked for. */
class SignalClock extends VirtualClock {
  readonly signals: (AbortSignal | undefined)[] = [];
  override sleep(delay: Parameters<VirtualClock["sleep"]>[0], signal?: AbortSignal): Promise<void> {
    this.signals.push(signal);
    return super.sleep(delay, signal);
  }
}

describe("what the wire lets go of (#1613 AC3)", () => {
  it("the wait for a refusal is let go once the stream has answered, and the wait for an idle stream after each event", async () => {
    const clock = new SignalClock();
    const opened = await openedSse(iteratorOf([event(1)]).iterator, clock);
    if ("refusal" in opened) throw new Error("open");

    const frames: string[] = [];
    for await (const frame of framesOf(opened, clock)) frames.push(frame);

    expect(clock.signals.length).toBeGreaterThanOrEqual(2);
    expect(clock.signals.every((signal) => signal?.aborted === true)).toBe(true);
  });

  it("an iterator with no return of its own is let go all the same", async () => {
    const clock = new VirtualClock();
    const bare: AsyncIterator<SequencedExecutionEvent> = {
      next: () => Promise.resolve({ done: true as const, value: undefined }),
    };
    const opened = await openedSse(bare, clock);
    if ("refusal" in opened) throw new Error("open");

    const frames: string[] = [];
    for await (const frame of framesOf(opened, clock)) frames.push(frame);

    expect(frames).toEqual(["retry: 1000\n\n"]);
  });

  it("a bad cursor never asks for the stream: the refusal is the answer, on Node and on Fetch", async () => {
    const clock = new VirtualClock();
    let asked = 0;
    const app = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: () => {
        asked += 1;
        return { [Symbol.asyncIterator]: () => iteratorOf([]).iterator };
      },
    });
    const node = response();

    await writeExecutionSse(
      app,
      clock,
      "r",
      asFixture<IncomingMessage>({ headers: { "last-event-id": "4x" } }),
      asFixture<ServerResponse>(node.res),
      {},
    );
    const fetched = await executionSseResponse(
      app,
      clock,
      "r",
      new Request("http://x/y", { headers: { "last-event-id": "-1" } }),
      {},
    );

    expect(asked).toBe(0);
    expect(node.state.status).toBe(400);
    expect(fetched.status).toBe(400);
  });

  it("a response that closes ends the stream that waits: the watch is told to stop, and the listener goes", async () => {
    const clock = new VirtualClock();
    const app = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (_id: string, options: { signal: AbortSignal }) => ({
        [Symbol.asyncIterator]: () => ({
          next: () =>
            new Promise<IteratorResult<SequencedExecutionEvent>>((resolve) => {
              options.signal.addEventListener("abort", () => {
                resolve({ done: true, value: undefined });
              });
            }),
          return: () => Promise.resolve({ done: true as const, value: undefined }),
        }),
      }),
    });
    const waiting = response();
    const serving = writeExecutionSse(
      app,
      clock,
      "r",
      asFixture<IncomingMessage>({ headers: {} }),
      asFixture<ServerResponse>(waiting.res),
      {},
    );
    await clock.advance(SSE_OPEN_GRACE);
    for (let at = 0; at < 20; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));

    waiting.res.emit("close");
    await serving;

    expect(waiting.written[0]).toBe("retry: 1000\n\n");
    expect(waiting.res.listenerCount("close")).toBe(0);
  });
});

describe("draining execution SSE streams (#1617)", () => {
  it("framesOf yields RETRY_FRAME, calls drain.leave(), and swallows rejected return() without waiting", async () => {
    const clock = new VirtualClock();
    const drain = new AbortController();
    let left = 0;
    const rejecting: AsyncIterator<SequencedExecutionEvent> = {
      next: () => new Promise<IteratorResult<SequencedExecutionEvent>>(() => undefined),
      return: () => Promise.reject(new Error("late store error")),
    };
    const opened = {
      events: rejecting,
      first: rejecting.next(),
    };
    const gen = framesOf(opened, clock, {
      signal: drain.signal,
      leave: () => {
        left += 1;
      },
    });
    expect(await gen.next()).toEqual({ done: false, value: "retry: 1000\n\n" });
    const pending = gen.next();
    drain.abort();
    expect(await pending).toEqual({ done: false, value: "retry: 1000\n\n" });
    expect(await gen.next()).toEqual({ done: true, value: undefined });
    expect(left).toBe(1);

    // drain with iterator that has no return method
    const drain2 = new AbortController();
    const bare: AsyncIterator<SequencedExecutionEvent> = {
      next: () => new Promise<IteratorResult<SequencedExecutionEvent>>(() => undefined),
    };
    const gen2 = framesOf({ events: bare, first: bare.next() }, clock, {
      signal: drain2.signal,
      leave: () => undefined,
    });
    await gen2.next();
    const pending2 = gen2.next();
    drain2.abort();
    expect(await pending2).toEqual({ done: false, value: "retry: 1000\n\n" });
    expect(await gen2.next()).toEqual({ done: true, value: undefined });

    // non-drained return() rejection surfaces to caller
    const failingReturn: AsyncIterator<SequencedExecutionEvent> = {
      next: () => Promise.resolve({ done: true, value: undefined }),
      return: () => Promise.reject(new Error("close failed")),
    };
    const opened3 = await openedSse(failingReturn, clock);
    if ("refusal" in opened3) throw new Error("open");
    await expect(
      (async () => {
        for await (const frame of framesOf(opened3, clock)) expect(frame).toBeDefined();
      })(),
    ).rejects.toThrow("close failed");
  });

  it("writeExecutionSse forwards drain/leave, releases drain listener on end, and aborts watch on request signal", async () => {
    const clock = new VirtualClock();
    const watchSignals: AbortSignal[] = [];
    const app = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (_id: string, options: { signal: AbortSignal }) => {
        watchSignals.push(options.signal);
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<SequencedExecutionEvent>>(() => undefined),
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        };
      },
    });
    const node = response();
    const serving = writeExecutionSse(
      app,
      clock,
      "r",
      asFixture<IncomingMessage>({ headers: {} }),
      asFixture<ServerResponse>(node.res),
      {},
    );
    await clock.advance(SSE_OPEN_GRACE);
    for (let at = 0; at < 10; at += 1) await new Promise<void>((resolve) => setImmediate(resolve));
    drainStreams(app);
    await serving;
    expect(node.written).toEqual(["retry: 1000\n\n", "retry: 1000\n\n"]);
    expect(watchSignals[0]?.aborted).toBe(true);

    // finished stream releases drain handler before drain fires
    const finished = response();
    const app2 = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: () => ({
        [Symbol.asyncIterator]: () => iteratorOf([event(1)]).iterator,
      }),
    });
    await writeExecutionSse(
      app2,
      clock,
      "r",
      asFixture<IncomingMessage>({ headers: {} }),
      asFixture<ServerResponse>(finished.res),
      {},
    );
    drainStreams(app2);
    await clock.advance(SSE_CLOSE_GRACE);
    expect(finished.res.destroyed).toBe(false);
  });

  it("executionSseResponse errors an unpulled stream after drain grace, forwards request abort, and releases on done/cancel", async () => {
    const clock = new VirtualClock();
    const watchSignals: AbortSignal[] = [];
    const appDrain = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (_id: string, options: { signal: AbortSignal }) => {
        watchSignals.push(options.signal);
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => new Promise<IteratorResult<SequencedExecutionEvent>>(() => undefined),
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        };
      },
    });
    const reqCtrl = new AbortController();
    const opening = executionSseResponse(
      appDrain,
      clock,
      "r",
      new Request("http://x/y", { signal: reqCtrl.signal }),
      {},
    );
    await clock.advance(SSE_OPEN_GRACE);
    const res = await opening;
    drainStreams(appDrain);
    await clock.advance(SSE_CLOSE_GRACE);
    expect(watchSignals[0]?.aborted).toBe(true);
    const reader = res.body?.getReader();
    await expect(reader?.read()).rejects.toThrow("the instance is stopping");

    // request signal abort propagates to watch signal
    const appReq = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (_id: string, options: { signal: AbortSignal }) => {
        watchSignals.push(options.signal);
        return { [Symbol.asyncIterator]: () => iteratorOf([event(1)]).iterator };
      },
    });
    const reqCtrl2 = new AbortController();
    await executionSseResponse(
      appReq,
      clock,
      "r",
      new Request("http://x/y", { signal: reqCtrl2.signal }),
      {},
    );
    reqCtrl2.abort();
    expect(watchSignals[1]?.aborted).toBe(true);

    // completing normally releases drain timer so later drain does not schedule grace sleep
    const appDone = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: () => ({ [Symbol.asyncIterator]: () => iteratorOf([event(1)]).iterator }),
    });
    const resDone = await executionSseResponse(appDone, clock, "r", new Request("http://x/y"), {});
    const doneReader = resDone.body?.getReader();
    while (!(await doneReader?.read())?.done) {
      /* drain */
    }
    let doneSlept = 0;
    const origSleepDone = clock.sleep.bind(clock);
    clock.sleep = (...args: Parameters<typeof origSleepDone>) => {
      doneSlept += 1;
      return origSleepDone(...args);
    };
    drainStreams(appDone);
    await clock.advance(SSE_CLOSE_GRACE);
    expect(doneSlept).toBe(0);
    clock.sleep = origSleepDone;
  });

  it("executionSseResponse cancels while suspended at yield and releases drain timer", async () => {
    const clock = new VirtualClock();
    // cancelling while suspended at yield calls return() and releases drain timer
    let cancelReturned = false;
    const appCancel = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: () => {
        let sent = false;
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              if (!sent) {
                sent = true;
                return Promise.resolve({ done: false as const, value: event(1) });
              }
              return new Promise<IteratorResult<SequencedExecutionEvent>>(() => undefined);
            },
            return: () => {
              cancelReturned = true;
              return Promise.resolve({ done: true, value: undefined });
            },
          }),
        };
      },
    });
    const resCancel = await executionSseResponse(
      appCancel,
      clock,
      "r",
      new Request("http://x/y"),
      {},
    );
    const cancelReader = resCancel.body?.getReader();
    expect((await cancelReader?.read())?.done).toBe(false); // retry frame
    expect((await cancelReader?.read())?.done).toBe(false); // event 1
    await cancelReader?.cancel();
    expect(cancelReturned).toBe(true);
    let slept = 0;
    const origSleep = clock.sleep.bind(clock);
    clock.sleep = (...args: Parameters<typeof origSleep>) => {
      slept += 1;
      return origSleep(...args);
    };
    drainStreams(appCancel);
    await clock.advance(SSE_CLOSE_GRACE);
    expect(slept).toBe(0);
    clock.sleep = origSleep;
  });

  it("executionSseResponse forwards drain signal and leave to framesOf so a pulled stream yields RETRY_FRAME and aborts immediately", async () => {
    const clock = new VirtualClock();
    const watchSignals: AbortSignal[] = [];
    const app = asFixture<Parameters<typeof eventsOf>[0]>({
      watchExecution: (_id: string, options: { signal: AbortSignal }) => {
        watchSignals.push(options.signal);
        let sent = false;
        return {
          [Symbol.asyncIterator]: () => ({
            next: () => {
              if (!sent) {
                sent = true;
                return Promise.resolve({ done: false as const, value: event(1) });
              }
              return new Promise<IteratorResult<SequencedExecutionEvent>>(() => undefined);
            },
            return: () => Promise.resolve({ done: true, value: undefined }),
          }),
        };
      },
    });
    const res = await executionSseResponse(app, clock, "r", new Request("http://x/y"), {});
    const reader = res.body?.getReader();
    if (reader === undefined) throw new Error("expected response body");
    const decoder = new TextDecoder();
    expect(decoder.decode((await reader.read()).value)).toBe("retry: 1000\n\n");
    expect(decoder.decode((await reader.read()).value)).toBe(frameOf(event(1)));

    const waiting = reader.read();
    drainStreams(app);
    const drained = await waiting;
    expect(drained.done).toBe(false);
    expect(decoder.decode(drained.value)).toBe("retry: 1000\n\n");
    expect(watchSignals[0]?.aborted).toBe(true);
    expect((await reader.read()).done).toBe(true);
  });
});
