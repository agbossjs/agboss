/**
 * #1617 AC1: a fetch `Request` served by a node listener — its method, path, headers and body arrive as a socket's would
 * bring them, the listener's head becomes the `Response`'s status and headers, its body a stream that is readable before the
 * listener ends, and a caller that aborts reaches the listener as a closed response.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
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
});
