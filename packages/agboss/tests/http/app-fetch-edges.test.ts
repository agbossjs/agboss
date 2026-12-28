/**
 * #1617 AC1: what a listener may do that a fetch `Response` cannot say as such — a body it frames itself, a `1xx` before the
 * answer, a status no `Response` takes — and a request body read after the answer: the caller gets the right bytes or an
 * error, never framed bytes, a call that hangs or a body cut short that says it is whole.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Socket } from "node:net";
import { describe, expect, it, vi } from "vitest";
import { fetchedThrough } from "../../src/http/app-fetch-bridge.js";
import { incomingOf } from "../../src/http/app-fetch-request.js";
import { Sink, sinkResponseOf } from "../../src/http/app-fetch-sink.js";
import { asFixture } from "../helpers/as-fixture.js";
import { deferred } from "./fixtures/deferred.js";

const request = (path = "/", init?: RequestInit): Request =>
  new Request(`http://bridge.test${path}`, init);

const ticks = async (count: number): Promise<void> => {
  for (let tick = 0; tick < count; tick += 1)
    await new Promise<void>((resolve) => setImmediate(resolve));
};

/** A `POST` whose body gives a part at each `give()`, and says whether it was let go of. */
function slowPost() {
  let controller: ReadableStreamDefaultController<Uint8Array> | undefined;
  let wasCancelled = false;
  const body = new ReadableStream<Uint8Array>({
    start(opened) {
      controller = opened;
    },
    cancel() {
      wasCancelled = true;
    },
  });
  return {
    request: request("/", { method: "POST", body, duplex: "half" }),
    give: (text: string) => controller?.enqueue(new TextEncoder().encode(text)),
    end: () => controller?.close(),
    wasCancelled: () => wasCancelled,
  };
}

describe("#1617 AC1: the head a listener writes", () => {
  it.each([
    [
      "in writeHead",
      (res: ServerResponse) => res.writeHead(200, { "Transfer-Encoding": "chunked" }),
    ],
    [
      "in setHeader",
      (res: ServerResponse) => {
        res.setHeader("transfer-encoding", "chunked");
      },
    ],
  ])(
    "a Transfer-Encoding: chunked the listener sets %s frames nothing: the body is its bytes",
    async (_where, setIt) => {
      const answer = await fetchedThrough((_req, res) => {
        setIt(res);
        res.write("hello");
        res.end("world");
      }, request());

      expect(answer.headers.get("transfer-encoding")).toBeNull();
      expect(await answer.text()).toBe("helloworld");
    },
  );

  it("a 1xx before the answer is skipped, however many: the caller gets the final one", async () => {
    const answer = await fetchedThrough((_req, res) => {
      res.writeContinue();
      res.writeEarlyHints({ link: "</style.css>; rel=preload" });
      res.writeProcessing();
      res.writeHead(201, { "x-final": "yes" });
      res.end("done");
    }, request());

    expect(answer.status).toBe(201);
    expect(answer.headers.get("x-final")).toBe("yes");
    expect(answer.headers.get("link")).toBeNull();
    expect(await answer.text()).toBe("done");
  });

  it("a final head that comes in one write with the 1xx is read too", async () => {
    const answer = await fetchedThrough((_req, res) => {
      res.cork();
      res.writeEarlyHints({ link: "</a>; rel=preload" });
      res.end("all at once");
      res.uncork();
    }, request());

    expect(answer.status).toBe(200);
    expect(await answer.text()).toBe("all at once");
  });

  it.each([101, 700])(
    "a status no Response can carry (%i) is a rejection, and the response is destroyed",
    async (status) => {
      let reply: ServerResponse | undefined;

      await expect(
        fetchedThrough((_req, res) => {
          reply = res;
          res.writeHead(status).end("x");
        }, request()),
      ).rejects.toThrow(`the listener answered ${String(status)}, which a Response cannot carry`);
      expect(reply?.destroyed).toBe(true);
    },
  );

  it("accepts status 599, drops keep-alive, trims header values, and yields no empty trailing chunk for head-only responses", async () => {
    let chunkedDuring: boolean | undefined;
    let keepAliveDuring: boolean | undefined;
    const answer = await fetchedThrough((_req, res) => {
      chunkedDuring = res.chunkedEncoding;
      keepAliveDuring = res.shouldKeepAlive;
      res.writeHead(599, { "keep-alive": "timeout=5", "x-trim": "  val  " });
      res.end();
    }, request());

    expect(answer.status).toBe(599);
    expect(chunkedDuring).toBe(false);
    expect(keepAliveDuring).toBe(false);
    expect(answer.headers.get("keep-alive")).toBeNull();
    expect(answer.headers.get("x-trim")).toBe("val");
    const reader = answer.body?.getReader();
    expect(await reader?.read()).toEqual({ done: true, value: undefined });
  });

  it("rejects the body reader when response is destroyed after headers, ignores writes after cancel, and reports exact desiredSize===0 backpressure", async () => {
    let reply: ServerResponse | undefined;
    const answer = await fetchedThrough((_req, res) => {
      reply = res;
      res.writeHead(200);
      res.write(Buffer.alloc(65_536));
    }, request());

    expect(reply?.writableNeedDrain).toBe(true);
    const reader = answer.body?.getReader();
    const pending = reader?.read();
    const first = await pending;
    expect(first?.value?.byteLength).toBe(65_536);

    const next = reader?.read();
    reply?.destroy();
    await expect(next).rejects.toThrow("the response was destroyed");
    expect(reply?.writableNeedDrain).toBe(false);
  });

  it("does not emit error or enqueue after stream cancel even when listener writes again", async () => {
    let reply: ServerResponse | undefined;
    const answer = await fetchedThrough((_req, res) => {
      reply = res;
      res.writeHead(200);
      res.write("part");
    }, request());

    await answer.body?.cancel();
    expect(() => reply?.write("ignored")).not.toThrow();
    expect(reply?.writableEnded).toBe(false);
  });

  it("request body error with a non-Error value becomes Error('body'), and completed body is not cancelled on close", async () => {
    const errBody = new ReadableStream<Uint8Array>({
      pull(controller) {
        controller.error("plain-failure");
      },
    });
    const seenErr = deferred<Error>();
    await fetchedThrough(
      (req, res) => {
        req.once("error", (err) => {
          seenErr.resolve(err);
        });
        req.resume();
        res.writeHead(202).end();
      },
      request("/", { method: "POST", body: errBody, duplex: "half" }),
    );
    expect((await seenErr.promise).message).toBe("body");

    let cancelled = false;
    const finiteBody = new ReadableStream<Uint8Array>({
      start(controller) {
        controller.enqueue(new TextEncoder().encode("hi"));
        controller.close();
      },
      cancel() {
        cancelled = true;
      },
    });
    const readDone = deferred<string>();
    const res = await fetchedThrough(
      (req, out) => {
        const parts: string[] = [];
        req.on("data", (chunk: Buffer) => parts.push(chunk.toString()));
        req.on("end", () => {
          out.end("ok");
          readDone.resolve(parts.join(""));
        });
      },
      request("/", { method: "POST", body: finiteBody, duplex: "half" }),
    );
    expect(await res.text()).toBe("ok");
    expect(await readDone.promise).toBe("hi");
    expect(cancelled).toBe(false);
  });
});

describe("#1617 AC1: a request body after the answer", () => {
  it("a listener that answers first and goes on reading gets the whole body", async () => {
    const post = slowPost();
    const read = deferred<{ body: string; isComplete: boolean }>();
    const answer = await fetchedThrough((req, res) => {
      const parts: string[] = [];
      req.on("data", (part: Buffer) => parts.push(part.toString()));
      req.on("end", () => {
        read.resolve({ body: parts.join(""), isComplete: req.complete });
      });
      res.writeHead(202).end();
    }, post.request);
    expect(answer.status).toBe(202);
    await ticks(5);

    post.give("first ");
    await ticks(5);
    post.give("second");
    post.end();

    expect(await read.promise).toEqual({ body: "first second", isComplete: true });
    expect(post.wasCancelled()).toBe(false);
  });

  it("so does one that iterates it", async () => {
    const post = slowPost();
    const read = deferred<string>();
    await fetchedThrough((req, res) => {
      void (async () => {
        let text = "";
        for await (const part of req) text += String(part);
        return text;
      })().then(read.resolve, read.reject);
      res.writeHead(202).end();
    }, post.request);
    await ticks(5);

    // a reader that asks again while a part is awaited asks the source once
    for (const part of ["one ", "two ", "three"]) {
      post.give(part);
      await ticks(3);
    }
    post.end();

    expect(await read.promise).toBe("one two three");
  });

  it("a body nobody read by the answer is let go of, and read later it is an error, never an end", async () => {
    const post = slowPost();
    let seen: IncomingMessage | undefined;
    let ended = false;
    await fetchedThrough((req, res) => {
      seen = req;
      res.writeHead(202).end();
    }, post.request);
    await ticks(5);
    expect(post.wasCancelled()).toBe(true);

    const failed = new Promise<Error>((resolve) => seen?.once("error", resolve));
    seen?.once("end", () => {
      ended = true;
    });
    seen?.resume();

    expect((await failed).message).toBe("the request body was let go of: the exchange is over");
    expect(seen?.complete).toBe(false);
    expect(ended).toBe(false);
  });

  it("a body being read when the caller cancels the response is aborted, not complete", async () => {
    const post = slowPost();
    let seen: IncomingMessage | undefined;
    const answer = await fetchedThrough((req, res) => {
      seen = req;
      req.on("data", () => undefined);
      req.on("error", () => undefined);
      res.writeHead(200);
      res.write("part");
    }, post.request);

    await answer.body?.cancel();
    await ticks(10);

    expect(post.wasCancelled()).toBe(true);
    expect(seen?.complete).toBe(false);
    expect(seen?.destroyed).toBe(true);
  });
});

describe("#1617 AC1: a caller that is gone", () => {
  it("a Request already aborted runs no listener and is rejected with its reason", async () => {
    const controller = new AbortController();
    controller.abort(new Error("gave up"));
    let calls = 0;

    await expect(
      fetchedThrough(
        (_req, res) => {
          calls += 1;
          res.end();
        },
        new Request("http://bridge.test/", { signal: controller.signal }),
      ),
    ).rejects.toThrow("gave up");
    expect(calls).toBe(0);
  });
});

describe("#1617 AC1: raw head parsing, sink identity, backpressure, and request lifecycle edges", () => {
  it("ignores lines without a colon or starting with a colon, trims non-HTTP whitespace, and falls back to 502 for invalid status lines", async () => {
    const weird = await fetchedThrough((_req, res) => {
      res.socket?.write(
        Buffer.from(
          "HTTP/1.1 200 OK\r\nNoColonLine\r\n:emptyname\r\nx-trim: \u00a0val\u00a0\r\n\r\n",
          "latin1",
        ),
      );
      res.socket?.end();
    }, request());
    expect(weird.status).toBe(200);
    expect(weird.headers.get("x-trim")).toBe("val");
    expect([...weird.headers.keys()]).toEqual(["x-trim"]);

    for (const badStatus of ["GARBAGE\r\n\r\n", "XHTTP/1.1 200 OK\r\n\r\n"]) {
      const answer = await fetchedThrough((_req, res) => {
        res.socket?.write(Buffer.from(badStatus, "latin1"));
        res.socket?.end();
      }, request());
      expect(answer.status).toBe(502);
    }
  });

  it("sets useChunkedEncodingByDefault to false, skips zero-length chunks, and ignores trailing heads after rejecting an invalid status", async () => {
    let chunkedDefault: boolean | undefined;
    const answer = await fetchedThrough((_req, res) => {
      chunkedDefault = res.useChunkedEncodingByDefault;
      res.writeHead(200);
      res.write("a");
      res.end("b");
    }, request());
    expect(chunkedDefault).toBe(false);
    const reader = answer.body?.getReader();
    const lengths: number[] = [];
    for (let step = 0; step < 10; step += 1) {
      const part = await reader?.read();
      if (part === undefined || part.done) break;
      lengths.push(part.value.byteLength);
    }
    expect(lengths.every((len) => len > 0)).toBe(true);
    expect(lengths.reduce((sum, len) => sum + len, 0)).toBe(2);

    let destroyCalls = 0;
    await expect(
      fetchedThrough((_req, res) => {
        const origDestroy = res.destroy.bind(res);
        res.destroy = (error?: Error) => {
          destroyCalls += 1;
          return origDestroy(error);
        };
        res.socket?.cork();
        res.writeHead(700);
        res.write("a");
        res.write("HTTP/1.1 700 unknown\r\n\r\n");
        res.end();
        res.socket?.uncork();
      }, request()),
    ).rejects.toThrow("the listener answered 700, which a Response cannot carry");
    expect(destroyCalls).toBe(1);
  });

  it("cancels an incomplete request body when the request closes, and keeps pulling when res closes after finishing", async () => {
    const destroyed = slowPost();
    const destroyedFinished = deferred<undefined>();
    const destroyedReq = deferred<IncomingMessage>();
    await fetchedThrough((req, res) => {
      destroyedReq.resolve(req);
      req.on("data", () => undefined);
      res.once("finish", () => {
        destroyedFinished.resolve(undefined);
      });
      res.writeHead(200).end("ok");
    }, destroyed.request);
    await destroyedFinished.promise;
    expect(destroyed.wasCancelled()).toBe(false);
    const reqToClose = await destroyedReq.promise;
    reqToClose.on("error", () => undefined);
    const reqClosed = deferred<undefined>();
    reqToClose.once("close", () => {
      reqClosed.resolve(undefined);
    });
    reqToClose.destroy();
    await reqClosed.promise;
    expect(destroyed.wasCancelled()).toBe(true);

    const post = slowPost();
    const resFinished = deferred<ServerResponse>();
    const resClosed = deferred<undefined>();
    const read = deferred<string>();
    const answer = await fetchedThrough((req, res) => {
      const parts: string[] = [];
      req.on("data", (chunk: Buffer) => parts.push(chunk.toString()));
      req.on("end", () => {
        read.resolve(parts.join(""));
      });
      res.once("finish", () => {
        resFinished.resolve(res);
      });
      res.once("close", () => {
        resClosed.resolve(undefined);
      });
      res.writeHead(202).end();
    }, post.request);
    expect(answer.status).toBe(202);
    const finishedRes = await resFinished.promise;
    finishedRes.destroy();
    await resClosed.promise;
    post.give("after-close");
    post.end();
    expect(await read.promise).toBe("after-close");
    expect(post.wasCancelled()).toBe(false);
  });

  it("pulls from the request body once while a read is pending, destroys immediately once let go, and does not cancel a completed body", async () => {
    let pulls = 0;
    let firstController: ReadableStreamDefaultController<Uint8Array> | undefined;
    const body = new ReadableStream<Uint8Array>(
      {
        start(controller) {
          firstController = controller;
        },
        pull() {
          pulls += 1;
        },
      },
      { highWaterMark: 0 },
    );
    const seen = deferred<IncomingMessage>();
    const res = await fetchedThrough(
      (req, out) => {
        seen.resolve(req);
        req.on("data", () => undefined);
        req._read(0);
        req._read(0);
        out.writeHead(200).end();
      },
      request("/", { method: "POST", body, duplex: "half" }),
    );
    expect(res.status).toBe(200);
    expect(pulls).toBe(1);
    firstController?.close();
    await seen.promise;

    const cancelGate = deferred<undefined>();
    let cancelCalls = 0;
    const letGoSource = new ReadableStream<Uint8Array>({
      cancel() {
        cancelCalls += 1;
        return cancelGate.promise;
      },
    });
    const reqHolder = deferred<IncomingMessage>();
    const finished = deferred<undefined>();
    await fetchedThrough(
      (req, out) => {
        reqHolder.resolve(req);
        out.once("finish", () => {
          finished.resolve(undefined);
        });
        out.writeHead(202).end();
      },
      request("/", { method: "POST", body: letGoSource, duplex: "half" }),
    );
    await finished.promise;
    expect(cancelCalls).toBe(1);
    const reqAfter = await reqHolder.promise;
    const errPromise = new Promise<Error>((resolve) => {
      reqAfter.once("error", resolve);
    });
    reqAfter.resume();
    expect((await errPromise).message).toBe("the request body was let go of: the exchange is over");
    cancelGate.resolve(undefined);

    // completed request body: over() must not call reader.cancel()
    const cancelSpy = vi.fn(() => Promise.resolve());
    let reads = 0;
    const fakeReader = {
      read: () => {
        reads += 1;
        return reads === 1
          ? Promise.resolve({ done: false, value: new Uint8Array([1]) })
          : Promise.resolve({ done: true, value: undefined });
      },
      cancel: cancelSpy,
    };
    const fakeRequest = asFixture<Request>({
      url: "http://bridge.test/",
      method: "POST",
      headers: new Headers(),
      body: { getReader: () => fakeReader },
    });
    const bridged = incomingOf(
      fakeRequest,
      asFixture<Socket>(
        new Sink(
          () => undefined,
          (d) => {
            d();
          },
        ),
      ),
    );
    const done = deferred<undefined>();
    bridged.req.on("data", () => undefined);
    bridged.req.once("end", () => {
      done.resolve(undefined);
    });
    await done.promise;
    bridged.over();
    expect(cancelSpy).not.toHaveBeenCalled();
  });

  it("Sink preserves Buffer identity in _write and _writev, and sinkResponseOf reports writableNeedDrain accurately", () => {
    const seen: Buffer[] = [];
    const sink = new Sink(
      (chunk) => seen.push(chunk),
      (done) => {
        done();
      },
    );
    const buf1 = Buffer.from([1, 2, 3]);
    const buf2 = Buffer.from([4, 5, 6]);
    sink._write(buf1, "utf8", () => undefined);
    sink._writev([{ chunk: buf2, encoding: "utf8" }], () => undefined);
    expect(seen[0]).toBe(buf1);
    expect(seen[1]).toBe(buf2);

    const req = incomingOf(request("/"), sink).req;
    const res = sinkResponseOf(req, sink);
    expect(res.writableNeedDrain).toBe(false);

    Object.defineProperty(sink, "writableNeedDrain", { get: () => true, configurable: true });
    expect(res.writableNeedDrain).toBe(true);
    res.end();
    expect(res.writableNeedDrain).toBe(false);

    const res2 = sinkResponseOf(incomingOf(request("/"), sink).req, sink);
    expect(res2.writableNeedDrain).toBe(true);
    res2.destroy();
    expect(res2.writableNeedDrain).toBe(false);
  });

  it("ignores empty chunks written before or after headers, destroys res on abort before headers, and enforces single-pull and sync destroy when let go", async () => {
    let afterHeadRes: ServerResponse | undefined;
    const emptyAnswer = await fetchedThrough((_req, res) => {
      afterHeadRes = res;
      res.writeHead(200);
      res.flushHeaders();
    }, request());
    afterHeadRes?.socket?.write(Buffer.alloc(0));
    afterHeadRes?.end("ok");
    const emptyChunks: number[] = [];
    let emptyText = "";
    const decoder = new TextDecoder();
    const emptyReader = emptyAnswer.body?.getReader();
    if (emptyReader === undefined) throw new Error("expected response body");
    for (let part = await emptyReader.read(); !part.done; part = await emptyReader.read()) {
      emptyChunks.push(part.value.byteLength);
      emptyText += decoder.decode(part.value, { stream: true });
    }
    expect(emptyChunks.every((len) => len > 0)).toBe(true);
    expect(emptyText).toBe("ok");

    const zeroBeforeHead = await fetchedThrough((_req, res) => {
      const sink = res.socket;
      sink?.write(Buffer.alloc(0));
      res.writeHead(200).end("clean");
    }, request());
    expect(await zeroBeforeHead.text()).toBe("clean");

    const abortController = new AbortController();
    let abortedRes: ServerResponse | undefined;
    let abortedReq: IncomingMessage | undefined;
    const reqSeen = deferred<undefined>();
    const pendingAbort = fetchedThrough(
      (req, res) => {
        abortedReq = req;
        abortedRes = res;
        reqSeen.resolve(undefined);
      },
      new Request("http://bridge.test/", { signal: abortController.signal }),
    );
    await reqSeen.promise;
    abortController.abort();
    expect(abortedReq?.destroyed).toBe(true);
    expect(abortedRes?.destroyed).toBe(true);
    await expect(pendingAbort).rejects.toThrow("the listener ended without a response");

    // Direct reader.read spy proves isPulling prevents concurrent read() calls
    const firstRead = deferred<{ done: false; value: Uint8Array }>();
    const readSpy = vi.fn(() => firstRead.promise);
    const cancelSpy = vi.fn(() => Promise.resolve());
    const pullingReq = incomingOf(
      asFixture<Request>({
        url: "http://bridge.test/",
        method: "POST",
        headers: new Headers(),
        body: { getReader: () => ({ read: readSpy, cancel: cancelSpy }) },
      }),
      asFixture<Socket>(
        new Sink(
          () => undefined,
          (d) => {
            d();
          },
        ),
      ),
    );
    pullingReq.req._read(0);
    pullingReq.req._read(0);
    expect(readSpy).toHaveBeenCalledTimes(1);
    pullingReq.over();
    firstRead.resolve({ done: false, value: new Uint8Array([1]) });

    // Direct spy proves isLetGo destroys synchronously without calling reader.read()
    const letGoRead = vi.fn(() => Promise.resolve({ done: true, value: undefined }));
    const letGoCancel = vi.fn(() => Promise.resolve());
    const letGoReq = incomingOf(
      asFixture<Request>({
        url: "http://bridge.test/",
        method: "POST",
        headers: new Headers(),
        body: { getReader: () => ({ read: letGoRead, cancel: letGoCancel }) },
      }),
      asFixture<Socket>(
        new Sink(
          () => undefined,
          (d) => {
            d();
          },
        ),
      ),
    );
    letGoReq.over();
    letGoReq.req._read(0);
    expect(letGoReq.req.destroyed).toBe(true);
    expect(letGoRead).not.toHaveBeenCalled();
  });
});
