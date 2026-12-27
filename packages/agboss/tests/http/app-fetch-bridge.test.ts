/**
 * #1617 AC1: a fetch `Request` served by a node listener — its method, path, headers and body arrive as a socket's would
 * bring them, the listener's head becomes the `Response`'s status and headers, its body a stream that is readable before the
 * listener ends, and a caller that aborts reaches the listener as a closed response.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import { Readable } from "node:stream";
import { describe, expect, it } from "vitest";
import { fetchedThrough } from "../../src/http/app-fetch-bridge.js";

const request = (path: string, init?: RequestInit): Request =>
  new Request(`http://bridge.test${path}`, init);

/** Throws a value that is no error. */
const throwUnknown = (value: unknown): never => {
  throw value;
};

const bodyOf = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

describe("#1617 AC1: fetch through a node listener", () => {
  it("the listener sees the method, the path with its query, the headers in lower case and the body", async () => {
    const seen: unknown[] = [];

    const answer = await fetchedThrough(
      (req, res) => {
        void bodyOf(req).then((body) => {
          seen.push({ method: req.method, url: req.url, type: req.headers["content-type"], body });
          res.end("ok");
        });
      },
      request("/a/b?x=1&y=2", {
        method: "PUT",
        body: "héllo",
        headers: { "Content-Type": "text/x" },
      }),
    );

    expect(await answer.text()).toBe("ok");
    expect(seen).toEqual([{ method: "PUT", url: "/a/b?x=1&y=2", type: "text/x", body: "héllo" }]);
  });

  it("the host of the URL is the request's host header, unless the caller sent one", async () => {
    const hosts: unknown[] = [];
    const listener = (req: IncomingMessage, res: ServerResponse): void => {
      hosts.push(req.headers.host);
      res.end();
    };

    await fetchedThrough(listener, new Request("http://bridge.test:8080/x"));
    await fetchedThrough(
      listener,
      new Request("http://bridge.test/x", { headers: { host: "elsewhere.test" } }),
    );

    expect(hosts).toEqual(["bridge.test:8080", "elsewhere.test"]);
  });

  it("a request with no body ends its stream: a listener reading it to the end is not left waiting", async () => {
    const answer = await fetchedThrough((req, res) => {
      void bodyOf(req).then((body) => res.end(`[${body}]`));
    }, request("/"));

    expect(await answer.text()).toBe("[]");
  });

  it("the status, the status message's code and every header — a repeated one repeats — come through; the connection's own do not", async () => {
    const answer = await fetchedThrough((_req, res) => {
      res.writeHead(418, {
        "x-one": "1",
        "set-cookie": ["a=1", "b=2"],
        "content-type": "text/plain",
      });
      res.end("tea");
    }, request("/"));

    expect(answer.status).toBe(418);
    expect(answer.headers.get("x-one")).toBe("1");
    expect(answer.headers.getSetCookie()).toEqual(["a=1", "b=2"]);
    expect(answer.headers.get("content-type")).toBe("text/plain");
    expect(answer.headers.get("connection")).toBeNull();
    expect(answer.headers.get("transfer-encoding")).toBeNull();
    expect(answer.headers.get("date")).toBeNull();
    expect(await answer.text()).toBe("tea");
  });

  it("a body written in parts is one body, and a header value may hold a colon", async () => {
    const answer = await fetchedThrough((_req, res) => {
      res.setHeader("x-url", "http://a:1/b");
      res.write("one ");
      res.write(Buffer.from("two "));
      res.end("three");
    }, request("/"));

    expect(answer.headers.get("x-url")).toBe("http://a:1/b");
    expect(await answer.text()).toBe("one two three");
  });

  it("the body streams: a part written is readable while the listener has not ended", async () => {
    let end: () => void = () => undefined;
    const answer = await fetchedThrough((_req, res) => {
      res.writeHead(200, { "content-type": "text/event-stream" });
      res.write("data: 1\n\n");
      end = () => res.end("data: 2\n\n");
    }, request("/"));
    const reader = answer.body?.getReader();

    const first = await reader?.read();
    end();
    const second = await reader?.read();
    const last = await reader?.read();

    expect(new TextDecoder().decode(first?.value)).toBe("data: 1\n\n");
    expect(new TextDecoder().decode(second?.value)).toBe("data: 2\n\n");
    expect(last?.done).toBe(true);
  });

  it("an answer that is only its head has an empty body, and a HEAD, a 204 and a 304 have none", async () => {
    const empty = await fetchedThrough((_req, res) => res.writeHead(200).end(), request("/"));
    const head = await fetchedThrough(
      (_req, res) => res.writeHead(200, { "content-length": "3" }).end(),
      request("/", { method: "HEAD" }),
    );
    const none = await fetchedThrough((_req, res) => res.writeHead(204).end(), request("/"));
    const same = await fetchedThrough((_req, res) => res.writeHead(304).end(), request("/"));

    expect(await empty.text()).toBe("");
    expect(head.body).toBeNull();
    expect(none.body).toBeNull();
    expect(same.body).toBeNull();
    expect([empty.status, head.status, none.status, same.status]).toEqual([200, 200, 204, 304]);
  });

  it("a listener that destroys its response before the head is a rejection, and one that throws too", async () => {
    await expect(
      fetchedThrough((_req, res: ServerResponse) => res.destroy(), request("/")),
    ).rejects.toThrow("the listener ended without a response");
    await expect(
      fetchedThrough(() => {
        throw new RangeError("no");
      }, request("/")),
    ).rejects.toThrow("no");
  });

  it("a listener that throws a value that is no error is a rejection with its own text", async () => {
    await expect(
      fetchedThrough(() => {
        throwUnknown("plain");
      }, request("/")),
    ).rejects.toThrow("the listener threw");
  });

  it("a caller that aborts closes the listener's request and response", async () => {
    const controller = new AbortController();
    const closed: string[] = [];
    let reply: ServerResponse | undefined;
    const answer = fetchedThrough(
      (req, res) => {
        reply = res;
        req.on("close", () => closed.push("request"));
        res.on("close", () => closed.push("response"));
        res.writeHead(200);
        res.write("part");
      },
      new Request("http://bridge.test/", { signal: controller.signal }),
    );
    await answer;

    controller.abort();
    await new Promise<void>((resolve) => reply?.once("close", resolve));

    expect(closed.sort()).toEqual(["request", "response"]);
    expect(reply?.destroyed).toBe(true);
  });

  it("a stream the caller cancels destroys the response", async () => {
    let reply: ServerResponse | undefined;
    const answer = await fetchedThrough((_req, res) => {
      reply = res;
      res.writeHead(200);
      res.write("part");
    }, request("/"));

    await answer.body?.cancel();

    expect(reply?.destroyed).toBe(true);
  });

  it("the request's body is pulled as the listener reads it: a listener that reads none pulls a bounded part", async () => {
    let pulls = 0;
    let cancelled = false;
    const source = new ReadableStream<Uint8Array>(
      {
        pull(controller) {
          pulls += 1;
          controller.enqueue(new Uint8Array(65_536));
        },
        cancel() {
          cancelled = true;
        },
      },
      { highWaterMark: 0 },
    );
    const answer = await fetchedThrough(
      (_req, res) => res.writeHead(200).end("done"),
      new Request("http://bridge.test/", {
        method: "POST",
        body: source,
        duplex: "half",
      }),
    );
    for (let tick = 0; tick < 20; tick += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    const pulled = pulls;
    await answer.body?.cancel();
    for (let tick = 0; tick < 20; tick += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));

    expect(pulled).toBeLessThanOrEqual(3);
    expect(cancelled).toBe(true);
  });

  it("a listener that reads the body gets all of it, a pull at a time", async () => {
    let sent = 0;
    const source = new ReadableStream<Uint8Array>({
      pull(controller) {
        sent += 1;
        if (sent > 5) controller.close();
        else controller.enqueue(new Uint8Array(1_000));
      },
    });
    const seen: number[] = [];
    await fetchedThrough(
      (req, res) => {
        void bodyOf(req).then((body) => {
          seen.push(body.length);
          res.end("ok");
        });
      },
      new Request("http://bridge.test/", {
        method: "POST",
        body: source,
        duplex: "half",
      }),
    );

    expect(seen).toEqual([5_000]);
  });

  it("a response the caller does not read holds the listener's writes back, and reading releases them", async () => {
    const chunk = Buffer.alloc(65_536);
    let writes = 0;
    let reply: ServerResponse | undefined;
    const answer = await fetchedThrough((_req, res) => {
      reply = res;
      res.writeHead(200);
      new Readable({
        read() {
          if (writes === 1_000) {
            this.push(null);
            return;
          }
          writes += 1;
          this.push(chunk);
        },
      }).pipe(res);
    }, request("/"));
    for (let tick = 0; tick < 20; tick += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));
    const whileUnread = writes;
    const held = reply?.writableNeedDrain;
    const total = (await answer.arrayBuffer()).byteLength;

    expect(held).toBe(true);
    expect(whileUnread).toBeLessThan(20);
    expect(writes).toBe(1_000);
    expect(total).toBe(1_000 * 65_536);
  });

  it("a listener that writes long non-ASCII strings and waits for the reader is not stalled (#1252)", async () => {
    // on a real socket Node 24 may never say that such a string was taken; the bridge takes every write whole
    const text = "日本語é".repeat(20_000);
    const answer = await fetchedThrough((_req, res) => {
      Readable.from(Array.from({ length: 50 }, () => text)).pipe(res);
    }, request("/"));

    expect(await answer.text()).toBe(text.repeat(50));
  });

  it("a response that was held and released says so: the next stream piped into it is written", async () => {
    const chunk = Buffer.alloc(65_536);
    const answer = await fetchedThrough((_req, res) => {
      const first = Readable.from([chunk, chunk, chunk, chunk]);
      first.once("end", () => {
        setImmediate(() => Readable.from([Buffer.from("last")]).pipe(res));
      });
      first.pipe(res, { end: false });
    }, request("/"));

    expect((await answer.arrayBuffer()).byteLength).toBe(4 * 65_536 + 4);
  });

  it("a stream the caller cancels releases a write that was held", async () => {
    let reply: ServerResponse | undefined;
    const answer = await fetchedThrough((_req, res) => {
      reply = res;
      res.writeHead(200);
      while (res.write(Buffer.alloc(65_536))) continue;
    }, request("/"));

    await answer.body?.cancel();

    expect(reply?.destroyed).toBe(true);
    expect(reply?.writableLength).toBe(0);
  });

  it("a stream cancelled while writes wait behind a held one destroys the response first and takes no later byte", async () => {
    let reply: ServerResponse | undefined;
    const afterCancel: boolean[] = [];
    const answer = await fetchedThrough((_req, res) => {
      reply = res;
      res.writeHead(200);
      res.write(Buffer.alloc(65_536));
      for (let part = 0; part < 5; part += 1) res.write("small");
    }, request("/"));
    const queued = reply?.writableLength ?? 0;

    await answer.body?.cancel();
    afterCancel.push(reply?.destroyed === true);
    for (let tick = 0; tick < 10; tick += 1)
      await new Promise<void>((resolve) => setImmediate(resolve));

    expect(queued).toBeGreaterThan(65_536);
    expect(afterCancel).toEqual([true]);
    expect(reply?.writableLength).toBe(0);
    expect(reply?.writableFinished).toBe(false);
  });
});
