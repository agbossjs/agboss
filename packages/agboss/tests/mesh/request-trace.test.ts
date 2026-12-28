/**
 * #1843 — whether a failed `fetch` had sent anything: only when no request of it was ever written to a
 * connection. The last error alone would lie: a redirect, a broken connection or a retry inside
 * `fetch` may hide a request that the server carried out. Node's own `fetch` over loopback sockets, and
 * what a resend inside it reports.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { channel, subscribe, type ChannelListener } from "node:diagnostics_channel";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { tracedFetch } from "../../src/mesh/request-trace.js";

const servers: Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map(closed));
});

const closed = (server: Server): Promise<void> =>
  new Promise((resolve) => {
    server.close(() => {
      resolve();
    });
  });

/** `server`'s address, listening on a free loopback port. */
async function listening(server: Server): Promise<string> {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

/** An address nobody listens on any more. */
async function deadAddress(): Promise<string> {
  const server = createServer();
  const address = await listening(server);
  await closed(server);
  return address;
}

/** A server that does `act` with a connection at its first bytes. */
function onFirstBytes(act: (socket: Socket) => void): Promise<string> {
  const server = createServer((socket) => {
    socket.on("error", () => undefined);
    socket.once("data", () => {
      act(socket);
    });
  });
  servers.push(server);
  return listening(server);
}

/** A server that answers every request. */
async function answering(): Promise<string> {
  const server = createHttpServer((request, response) => {
    request.resume().on("end", () => response.end("ok"));
  });
  servers.push(server);
  return `http://${await listening(server)}/`;
}

// this process's fetch has been heard: it reports what it writes
beforeEach(async () => {
  const url = await answering();
  const answer = await tracedFetch(
    () => fetch(url),
    () => undefined,
  );
  await answer.text();
});

const post = (url: string) => () => fetch(url, { method: "POST", body: "{}" });

/** What a failed fetch is told: whether nothing had left, and its error's code. */
async function failureOf(send: () => Promise<unknown>) {
  let isUnsent = false;
  const error = await tracedFetch(send, () => {
    isUnsent = true;
  }).then(
    () => {
      throw new Error("the fetch did not fail");
    },
    (thrown: unknown) => thrown,
  );
  const cause = error instanceof Error ? error.cause : undefined;
  return { isUnsent, code: (cause as { readonly code?: string } | undefined)?.code };
}

it("ignores malformed diagnostics channel payloads and multiple requests or non-object causes", async () => {
  const uncaught: unknown[] = [];
  const onUncaught = (error: unknown) => {
    uncaught.push(error);
  };
  process.on("uncaughtException", onUncaught);
  try {
    await tracedFetch(
      () => Promise.resolve(),
      () => undefined,
    );
    const made = channel("undici:request:create");
    const headers = channel("undici:client:sendHeaders");
    const errorCh = channel("undici:request:error");
    const connectErr = channel("undici:client:connectError");
    class TwoReq {
      readonly kind = "two";
    }
    const seed = new TwoReq();
    made.publish({ request: seed });
    headers.publish({ request: seed });
    channel("undici:request:bodySent").publish({ request: seed });

    expect(() => {
      made.publish(null);
      made.publish({ request: null });
      made.publish({ request: "not-an-object" });
      headers.publish({ request: undefined });
      headers.publish({ request: {} });
      channel("undici:request:bodySent").publish({ request: {} });
      errorCh.publish({ request: undefined });
      connectErr.publish({ error: undefined });
    }).not.toThrow();
    await new Promise<void>((resolve) => setImmediate(resolve));
    expect(uncaught).toEqual([]);

    // an untracked plain object published on written channels must not mark Object as heard
    await expect(
      tracedFetch(() => {
        const plain = {};
        const err = new Error("connect ECONNREFUSED");
        made.publish({ request: plain });
        connectErr.publish({ error: err });
        errorCh.publish({ request: plain, error: err });
        return Promise.reject(new TypeError("fetch failed", { cause: err }));
      }, vi.fn()),
    ).rejects.toThrow("fetch failed");
    const plainUnsent = vi.fn();
    await expect(
      tracedFetch(() => {
        const plain = {};
        const err = new Error("connect ECONNREFUSED");
        made.publish({ request: plain });
        connectErr.publish({ error: err });
        errorCh.publish({ request: plain, error: err });
        return Promise.reject(new TypeError("fetch failed", { cause: err }));
      }, plainUnsent),
    ).rejects.toThrow("fetch failed");
    expect(plainUnsent).not.toHaveBeenCalled();

    // two requests created in one tracedFetch -> never proven unsent
    const unsent = vi.fn();
    await expect(
      tracedFetch(() => {
        const r1 = new TwoReq();
        const r2 = new TwoReq();
        const err = new Error("connect ECONNREFUSED");
        made.publish({ request: r1 });
        made.publish({ request: r2 });
        connectErr.publish({ error: err });
        errorCh.publish({ request: r1, error: err });
        return Promise.reject(new TypeError("fetch failed", { cause: err }));
      }, unsent),
    ).rejects.toThrow("fetch failed");
    expect(unsent).not.toHaveBeenCalled();

    // unheard request class and missing cause -> never throws, never calls unsent
    class NeverHeard {
      readonly kind = "unheard";
    }
    await expect(
      tracedFetch(() => {
        made.publish({ request: new NeverHeard() });
        return Promise.reject(new TypeError("no cause"));
      }, unsent),
    ).rejects.toThrow("no cause");
    expect(unsent).not.toHaveBeenCalled();
  } finally {
    process.off("uncaughtException", onUncaught);
  }
});

describe("#1843: a fetch that failed before its connection was made sent nothing", () => {
  it("a refused connection", async () => {
    expect(await failureOf(post(`http://${await deadAddress()}/`))).toEqual({
      isUnsent: true,
      code: "ECONNREFUSED",
    });
  });

  it("a TLS handshake that failed", async () => {
    const plain = await onFirstBytes((socket) => socket.end("no TLS here\r\n\r\n"));
    expect((await failureOf(post(`https://${plain}/`))).isUnsent).toBe(true);
  });

  it("a kept connection that is gone, and the new one refused: this request was never written", async () => {
    const server = createHttpServer((request, response) => {
      request.resume().on("end", () => response.end("ok"));
    });
    const url = `http://${await listening(server)}/`;
    await (await tracedFetch(post(url), () => undefined)).text();
    server.closeAllConnections();
    await closed(server);

    expect((await failureOf(post(url))).isUnsent).toBe(true);
  });
});

describe("#1843: a fetch that wrote a request may have been carried out, whatever its last error", () => {
  it("a connection reset after the request", async () => {
    const address = await onFirstBytes((socket) => socket.resetAndDestroy());
    expect(await failureOf(post(`http://${address}/`))).toEqual({
      isUnsent: false,
      code: "ECONNRESET",
    });
  });

  it("a redirect that repeats the POST at an address that refuses: ECONNREFUSED, but the first was sent", async () => {
    const dead = await deadAddress();
    const server = createHttpServer((request, response) => {
      request.resume().on("end", () => {
        response.writeHead(307, { location: `http://${dead}/` }).end();
      });
    });
    servers.push(server);

    expect(await failureOf(post(`http://${await listening(server)}/`))).toEqual({
      isUnsent: false,
      code: "ECONNREFUSED",
    });
  });

  /** A try of the same call made in another context, as a pool makes a request that waited in its queue. */
  const elsewhere = AsyncLocalStorage.snapshot();

  it("tries inside fetch: refused, then sent out of sight and reset, then refused again", async () => {
    const dead = `http://${await deadAddress()}/`;
    let acted = 0;
    const live = await onFirstBytes((socket) => {
      acted += 1;
      socket.resetAndDestroy();
    });
    const refused = post(dead);
    const sentUnseen = () => elsewhere(post(`http://${live}/`));

    const reset = await failureOf(() => refused().catch(sentUnseen));
    const refusedUnseen = await failureOf(() =>
      refused()
        .catch(sentUnseen)
        .catch(() => elsewhere(refused)),
    );
    const refusedInSight = await failureOf(() => refused().catch(sentUnseen).catch(refused));

    expect(acted).toBe(3);
    expect(reset).toEqual({ isUnsent: false, code: "ECONNRESET" });
    expect(refusedUnseen).toEqual({ isUnsent: false, code: "ECONNREFUSED" });
    expect(refusedInSight).toEqual({ isUnsent: false, code: "ECONNREFUSED" });
  });

  const made = channel("undici:request:create");
  const headers = channel("undici:client:sendHeaders");
  const body = channel("undici:request:bodySent");
  /** A request of an undici that has reported others before. */
  class HeardRequest {
    readonly method = "POST";
  }
  beforeEach(() => {
    const request = new HeardRequest();
    made.publish({ request });
    headers.publish({ request });
    body.publish({ request });
  });

  /** A fetch whose request is `request`: no connection could be made for it, after `meanwhile`. */
  const unconnected =
    (request: unknown, meanwhile: () => void = () => undefined) =>
    () => {
      const error = new Error("connect ECONNREFUSED");
      made.publish({ request });
      meanwhile();
      channel("undici:client:connectError").publish({ error });
      channel("undici:request:error").publish({ request, error });
      return Promise.reject(new TypeError("fetch failed", { cause: error }));
    };

  it.each([
    ["its headers", headers],
    ["its body", body],
  ])("a request reported by %s alone was sent", async (_what, written) => {
    const request = new HeardRequest();
    const sent = unconnected(request, () => {
      written.publish({ request });
    });
    expect((await failureOf(sent)).isUnsent).toBe(false);
  });

  it("another call's request written meanwhile is not this call's", async () => {
    const request = new HeardRequest();
    made.publish({ request });
    const mine = unconnected(new HeardRequest(), () => {
      headers.publish({ request });
    });
    expect((await failureOf(mine)).isUnsent).toBe(true);
  });

  it("requests of an undici never heard, or that cannot be read, prove nothing", async () => {
    class UnheardRequest {
      readonly method = "POST";
    }
    const unreadable = unconnected(new HeardRequest(), () => {
      made.publish({});
    });
    expect((await failureOf(unconnected(new UnheardRequest()))).isUnsent).toBe(false);
    expect((await failureOf(unreadable)).isUnsent).toBe(false);
  });

  it("a fetch that reports nothing (another one in its place) proves nothing", async () => {
    const silent = () => Promise.reject(new TypeError("fetch failed"));
    expect((await failureOf(silent)).isUnsent).toBe(false);
  });
});

describe("#1843: a Node whose fetch lacks a channel", () => {
  afterEach(() => {
    vi.doUnmock("node:diagnostics_channel");
    vi.resetModules();
  });

  /** Whether a refused connection counts as unsent while `missing` says nothing; the fetch was used before. */
  async function refusedWithout(missing: string | undefined): Promise<boolean> {
    vi.resetModules();
    vi.doMock("node:diagnostics_channel", () => ({
      subscribe: (name: string, listener: ChannelListener) => {
        if (name !== missing) subscribe(name, listener);
      },
    }));
    const { tracedFetch: traced } = await import("../../src/mesh/request-trace.js");
    const url = await answering();
    const used = await traced(
      () => fetch(url),
      () => undefined,
    );
    await used.text();
    let isUnsent = false;
    const dead = `http://${await deadAddress()}/`;
    await expect(
      traced(post(dead), () => {
        isUnsent = true;
      }),
    ).rejects.toThrow("fetch failed");
    return isUnsent;
  }

  it("with every channel a refused connection is unsent", async () => {
    expect(await refusedWithout(undefined)).toBe(true);
  });

  it.each([
    "undici:request:create",
    "undici:client:sendHeaders",
    "undici:request:bodySent",
    "undici:client:connectError",
    "undici:request:error",
  ])("without %s nothing is proved: unknown", async (missing) => {
    expect(await refusedWithout(missing)).toBe(false);
  });
});

it("a fetch that did not fail gives its value", async () => {
  await expect(
    tracedFetch(
      () => Promise.resolve(3),
      () => undefined,
    ),
  ).resolves.toBe(3);
});
