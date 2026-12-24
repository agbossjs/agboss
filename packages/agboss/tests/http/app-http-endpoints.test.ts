/**
 * #1617 AC1: the adapter serves a real application's A2A and MCP endpoints and its probes, over `fetch` and over a real
 * socket (`serveAppHttp`), and the drain closes the application after the requests in flight.
 */
import { afterEach, describe, expect, it } from "vitest";
import type { App } from "../../src/app/types.js";
import { ConfigError } from "../../src/core/error-families/config-errors.js";
import { createAppFetchHandler } from "../../src/http/app-fetch-handler.js";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import { ScriptBook } from "../../src/testing/script-book.js";
import { createTestAppWith } from "../../src/testing/create-app-with.js";
import { offline } from "../a2a/fixtures/remote.workflow.js";
import {
  ShopA2AExpose,
  ShopApplication,
  ShopMcpEndpoint,
} from "../a2a/fixtures/contracts.workflow.js";

const apps: App[] = [];
afterEach(async () => {
  await Promise.all(apps.splice(0).map((app) => app.close()));
});

async function shop(): Promise<App> {
  const app = await createTestAppWith(ShopApplication, offline(new ScriptBook()));
  apps.push(app);
  return app;
}

const endpoints = [
  { endpoint: ShopA2AExpose, base: "/a2a", allowAnonymous: true },
  { endpoint: ShopMcpEndpoint, base: "/mcp", allowAnonymous: true },
];
const MCP_HEADERS = {
  "content-type": "application/json",
  accept: "application/json, text/event-stream",
};
const INITIALIZE = JSON.stringify({
  jsonrpc: "2.0",
  id: 1,
  method: "initialize",
  params: {
    protocolVersion: "2025-03-26",
    capabilities: {},
    clientInfo: { name: "t", version: "1" },
  },
});

describe("#1617 AC1: the endpoints of a real application, over fetch", () => {
  it("the agent card of an @A2AEndpoint, at its base", async () => {
    const handle = createAppFetchHandler(await shop(), {
      endpoints,
      publicUrl: "https://shop.example.test",
    });

    const answer = await handle(new Request("http://adapter.test/a2a/.well-known/agent-card.json"));

    expect(answer.status).toBe(200);
    expect(await answer.json()).toMatchObject({
      name: "shop-a2a-expose",
      supportedInterfaces: [{ url: "https://shop.example.test/a2a" }],
    });
  });

  it("an @McpEndpoint opens a session at its base: initialize answers 200 with a session id", async () => {
    const handle = createAppFetchHandler(await shop(), {
      endpoints,
      publicUrl: "https://shop.example.test",
    });

    const answer = await handle(
      new Request("http://adapter.test/mcp", {
        method: "POST",
        headers: MCP_HEADERS,
        body: INITIALIZE,
      }),
    );

    expect(answer.status).toBe(200);
    expect(answer.headers.get("mcp-session-id")).toMatch(/^[0-9a-f-]{36}$/u);
    expect(await answer.text()).toContain('"serverInfo":{"name":"shop-mcp-expose"');
  });

  it("the probes of the real application, with the endpoints beside them", async () => {
    const handle = createAppFetchHandler(await shop(), {
      endpoints,
      publicUrl: "https://shop.example.test",
    });

    const live = await handle(new Request("http://adapter.test/livez"));
    const ready = await handle(new Request("http://adapter.test/readyz"));

    expect([live.status, ready.status]).toEqual([200, 200]);
    expect(await ready.json()).toMatchObject({ isReady: true, isAlive: true });
  });

  it("an A2A endpoint with no publicUrl is refused at construction, naming it", async () => {
    const app = await shop();

    expect(() => createAppHttpHandler(app, { endpoints: endpoints.slice(0, 1) })).toThrow(
      ConfigError.Option,
    );
    expect(() => createAppHttpHandler(app, { endpoints: endpoints.slice(0, 1) })).toThrow(
      /\[http\.public-url-required\] ShopA2AExpose is served at \/a2a/u,
    );
  });

  it("an endpoint the application does not list is refused at construction", async () => {
    const app = await shop();
    class Stranger {
      readonly unused = true;
    }

    expect(() =>
      createAppHttpHandler(app, {
        endpoints: [{ endpoint: Stranger, base: "/x" }],
        publicUrl: "https://x.test",
      }),
    ).toThrow();
  });

  it("the endpoint's own refusal passes: no authenticator and no allowAnonymous is a ConfigError", async () => {
    const app = await shop();

    expect(() =>
      createAppHttpHandler(app, { endpoints: [{ endpoint: ShopMcpEndpoint, base: "/mcp" }] }),
    ).toThrow(/authenticator-required-for-tenant-context/u);
  });
});

describe("#1617 AC1: serveAppHttp over a real socket", () => {
  it("serves the card with the URL it listens at when it has no publicUrl, and the probes", async () => {
    const app = await shop();
    const server = await serveAppHttp(app, {
      port: 0,
      host: "127.0.0.1",
      handleSignals: false,
      endpoints: endpoints.slice(0, 1),
    });

    const card = await (await fetch(`${server.url}/a2a/.well-known/agent-card.json`)).json();
    const ready = await fetch(`${server.url}/readyz`);
    await server.close();

    expect(server.port).toBeGreaterThan(0);
    expect(card).toMatchObject({ supportedInterfaces: [{ url: `${server.url}/a2a` }] });
    expect(ready.status).toBe(200);
  });
});
