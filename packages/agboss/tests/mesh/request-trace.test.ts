/**
 * #1843 — whether a failed `fetch` had sent anything: only when no request of it was ever written to a
 * connection. The last error alone would lie: a redirect, a broken connection or a retry inside
 * `fetch` may hide a request that the server carried out. Node's own `fetch` over loopback sockets, and
 * what a resend inside it reports.
 */
import { channel } from "node:diagnostics_channel";
import { createServer as createHttpServer } from "node:http";
import { createServer, type AddressInfo, type Server, type Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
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

  const made = channel("undici:request:create");
  const refused = () => Promise.reject(new TypeError("fetch failed"));

  it.each(["undici:client:sendHeaders", "undici:request:bodySent"])(
    "a request sent again inside fetch (HTTP/2, a retrying dispatcher), the first one told by %s",
    async (left) => {
      const resent = () => {
        const request = {};
        made.publish({ request });
        channel(left).publish({ request });
        made.publish({ request: {} });
        return refused();
      };
      expect((await failureOf(resent)).isUnsent).toBe(false);
    },
  );

  it("another call's request written meanwhile is not this call's", async () => {
    const other = {};
    const mine = () => {
      made.publish({ request: {} });
      channel("undici:client:sendHeaders").publish({ request: other });
      return refused();
    };
    expect((await failureOf(mine)).isUnsent).toBe(true);
  });

  it("a fetch that reports nothing (another one in its place) proves nothing", async () => {
    expect((await failureOf(refused)).isUnsent).toBe(false);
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
