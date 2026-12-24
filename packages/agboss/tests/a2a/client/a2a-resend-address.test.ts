/**
 * #1619: a card's address with a query or a fragment in it never makes a message look like a read. An agent on a real socket that
 * speaks HTTP+JSON and is not declared an AGBoss application counts what it runs, and refuses the credential after the work.
 */
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { Message } from "@a2a-js/sdk";
import { afterEach, describe, expect, it } from "vitest";
import { resolvedAgentOf } from "../../../src/a2a/client/a2a-agent-config.js";
import { A2APeerKind } from "../../../src/a2a/client/a2a-card.js";
import { cardCacheOf } from "../../../src/a2a/client/a2a-client-cache.js";
import { watchedSend } from "../../../src/a2a/client/a2a-wire-errors.js";
import { bearer } from "../../../src/environments/define-env.js";
import { secret } from "../../../src/environments/secret.js";
import { rotating, TestStore } from "../../environments/support/rotating.js";

const servers: Server[] = [];
afterEach(async () => {
  for (const server of servers.splice(0)) {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  }
});

async function listening(server: Server): Promise<string> {
  servers.push(server);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}`;
}

/** An agent over HTTP+JSON that is no AGBoss application, whose card gives `suffix` with its address; it works, then refuses `k1`. */
async function foreignAgent(suffix: string) {
  const ran: string[] = [];
  let origin = "";
  const server = createServer((req, res) => {
    const isAccepted = req.headers.authorization === "Bearer k2";
    if (req.method !== "GET") ran.push([req.headers.authorization, req.method, req.url].join(" "));
    const card = {
      ...{ name: "foreign", description: "d", version: "1.0.0", capabilities: {} },
      supportedInterfaces: [
        { url: `${origin}/a2a${suffix}`, protocolBinding: "HTTP+JSON", protocolVersion: "1.0" },
      ],
      ...{ defaultInputModes: ["text/plain"], defaultOutputModes: ["text/plain"], skills: [] },
    };
    req.resume();
    req.on("end", () => {
      if (req.method === "GET") res.setHeader("content-type", "application/json");
      else if (!isAccepted) res.statusCode = 401;
      res.end(req.method === "GET" ? JSON.stringify(card) : "denied");
    });
  });
  origin = await listening(server);
  return { ran, url: `${origin}/a2a` };
}

/** A client of the agent at `url` whose token was `k1` as it read the card, and is `k2` in the store by now. */
async function clientOf(url: string) {
  const key = secret("A2A_RESEND_KEY");
  const store = new TestStore("k1");
  const { env, clock, manager } = await rotating([[key, store]]);
  const declared = { url, allowedOrigins: [], headers: { authorization: bearer(key) } };
  const cards = cardCacheOf({
    agent: "foreign",
    contract: undefined,
    resolved: resolvedAgentOf("foreign", declared, env),
    options: {},
    dynamicHeaders: () => Promise.resolve({}),
  });
  const { client } = await cards.wireOf(clock, undefined);
  store.value = "k2";
  return { client, manager };
}

describe("#1619: a message over HTTP+JSON to an agent that is not declared", () => {
  it.each([
    ["a plain address", ""],
    ["a query in the card's address", "?api-version=1"],
    ["a fragment in the card's address", "#v1"],
    ["a card's address that reads as a cancel", "/tasks/1:cancel?next="],
  ])("%s: run once after a 401", async (_name, suffix) => {
    const agent = await foreignAgent(suffix);
    const { client, manager } = await clientOf(agent.url);
    const { signal } = new AbortController();
    const message = Message.fromJSON({
      messageId: "m-1",
      role: "ROLE_USER",
      parts: [{ text: "pay" }],
    });
    const request = { tenant: "", message, configuration: undefined, metadata: undefined };

    const sent = watchedSend(
      { agent: "foreign", peer: { kind: A2APeerKind.Foreign }, signal },
      () => client.sendMessage(request),
    );

    await expect(sent).rejects.toMatchObject({ httpStatus: 401 });
    expect(agent.ran).toEqual([expect.stringMatching(/^Bearer k1 POST /)]);
    await manager.close();
  });

  it("the same client's cancel, which asks for the same again: sent once more, with the renewed token", async () => {
    const agent = await foreignAgent("");
    const { client, manager } = await clientOf(agent.url);

    // the agent's answer is no task: only what reached it counts here
    await client.cancelTask({ tenant: "", id: "t-1", metadata: undefined }).catch(() => undefined);

    expect(agent.ran).toEqual([
      "Bearer k1 POST /a2a/tasks/t-1:cancel",
      "Bearer k2 POST /a2a/tasks/t-1:cancel",
    ]);
    await manager.close();
  });
});
