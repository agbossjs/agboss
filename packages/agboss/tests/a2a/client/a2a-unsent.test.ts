/**
 * #1843 — an A2A send for which no connection was made certainly did nothing: `sent: false`, the
 * intent `Failed`. Only the platform's own `fetch` can prove it: an application's `fetcher` may have
 * sent the request before, so what it throws is of unknown outcome unless it says that it sent nothing.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { afterEach, describe, expect, it } from "vitest";
import { A2AClient } from "../../../src/a2a/index.js";
import { A2AError } from "../../../src/core/error-families/remote-errors.js";
import { AGENT_URL, scripts, SdkAgent } from "./support/sdk-agent.js";

const servers: Server[] = [];
afterEach(() => {
  for (const server of servers.splice(0)) {
    server.close();
    server.closeAllConnections();
  }
});

const listening = async (server: Server): Promise<string> => {
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
};

const agent = () => new SdkAgent({ script: scripts.completeWith({ data: { text: "paid" } }) });

/** An agent's card on a loopback port; the agent itself is at `at`. */
async function cardFor(at: string): Promise<string> {
  const { card } = agent();
  const served = {
    ...card,
    supportedInterfaces: card.supportedInterfaces.map((one) => ({ ...one, url: at })),
  };
  const server = createServer((_request, response) => {
    response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify(served));
  });
  servers.push(server);
  return listening(server);
}

const failureOf = (client: A2AClient<object, object>): Promise<unknown> =>
  client.send("pay invoice 7").then(
    () => {
      throw new Error("the send did not fail");
    },
    (error: unknown) => error,
  );

describe("#1843: over the platform's own fetch", () => {
  it("a refused connection: the send never left", async () => {
    const gone = createServer();
    const at = await listening(gone);
    await new Promise((closed) => gone.close(closed));
    const url = await cardFor(at);

    const error = await failureOf(new A2AClient({ url, allowedOrigins: [at] }));

    expect(error).toBeInstanceOf(A2AError.Unavailable);
    expect(error).toMatchObject({ sent: false });
  });

  it("a connection reset after the request: the agent may have acted", async () => {
    let taken = 0;
    const resetting = createServer((request) => {
      request.resume().on("end", () => {
        taken += 1;
        request.socket.resetAndDestroy();
      });
    });
    servers.push(resetting);
    const at = await listening(resetting);
    const url = await cardFor(at);

    const error = await failureOf(new A2AClient({ url, allowedOrigins: [at] }));

    expect(error).toBeInstanceOf(A2AError.Unavailable);
    expect(error).toMatchObject({ sent: true });
    expect(taken).toBe(1);
  });
});

describe("#1843: over an application's fetcher", () => {
  /** The agent's fetcher, whose sends fail with `error`. */
  const failing = (error: unknown): typeof fetch => {
    const { fetcher } = agent();
    return (input, init) =>
      init?.method === "POST" ? Promise.reject(error) : fetcher(input, init);
  };
  const clientOf = (error: unknown) => new A2AClient({ url: AGENT_URL, fetcher: failing(error) });

  it("ECONNREFUSED is no proof: it may have sent the request before", async () => {
    const refused = Object.assign(new Error("connect ECONNREFUSED"), { code: "ECONNREFUSED" });

    expect(
      await failureOf(clientOf(new TypeError("fetch failed", { cause: refused }))),
    ).toMatchObject({ code: "a2a.unavailable", sent: true });
  });

  it("one that says it sent nothing is believed; one that does not know is not", async () => {
    expect(await failureOf(clientOf(new A2AError.Unavailable({ sent: false })))).toMatchObject({
      code: "a2a.unavailable",
      sent: false,
    });
    expect(await failureOf(clientOf(new A2AError.Unavailable({})))).toMatchObject({
      code: "a2a.unavailable",
      sent: true,
    });
  });
});
