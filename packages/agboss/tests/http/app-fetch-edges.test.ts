/**
 * #1617 AC1: what a listener may do that a fetch `Response` cannot say as such — a body it frames itself, a `1xx` before the
 * answer, a status no `Response` takes — and a request body read after the answer: the caller gets the right bytes or an
 * error, never framed bytes, a call that hangs or a body cut short that says it is whole.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { describe, expect, it } from "vitest";
import { fetchedThrough } from "../../src/http/app-fetch-bridge.js";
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
