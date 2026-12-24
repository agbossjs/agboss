/**
 * #1617: MCP clients at the stop of an instance — one that is only connected (its notification stream open) holds nothing and
 * makes no exit code 1; a tool call that runs is waited for and answered; nothing new is opened on an instance that stops.
 */
import { afterEach, describe, expect, it } from "vitest";
import { createAppHttpHandler } from "../../src/http/app-http-handler.js";
import { serveAppHttp } from "../../src/http/app-http-server.js";
import { drainStreams } from "../../src/http/stream-drain.js";
import type { RunningAppHttpServer } from "../../src/http/app-http-types.js";
import { ExecutionStatus } from "../../src/app/types.js";
import { HttpAuthResult } from "../../src/http/http-auth.js";
import { HttpAuthenticator } from "../../src/http/http-authenticator.js";
import { McpEndpoint } from "../../src/mcp/mcp-endpoint.decorator.js";
import { mcpHttpListener } from "../../src/mcp/mcp-http-listener.js";
import { seconds } from "../../src/units/index.js";
import { deferred } from "../http/fixtures/deferred.js";
import { fakeApp } from "../http/fixtures/fake-app.js";
import { ChatStart } from "../testing/fixtures/desk.workflow.js";

@McpEndpoint({ name: "drain-mcp", version: "1.0.0", tools: [ChatStart] })
class DrainMcp {}

@HttpAuthenticator()
class AnyoneAuthenticator {
  authenticate() {
    return HttpAuthResult.authenticated({ ownerId: "alice" });
  }
}

const running: RunningAppHttpServer[] = [];
afterEach(async () => {
  await Promise.allSettled(running.splice(0).map((server) => server.close()));
});

const turn = (): Promise<void> =>
  new Promise((resolve) => {
    setImmediate(resolve);
  });
async function until(done: () => boolean): Promise<void> {
  while (!done()) await turn();
}

const MCP = { "content-type": "application/json", accept: "application/json, text/event-stream" };
const message = (id: number, method: string, params: object = {}): string =>
  JSON.stringify({ jsonrpc: "2.0", id, method, params });
const INIT = message(1, "initialize", {
  protocolVersion: "2025-03-26",
  capabilities: {},
  clientInfo: { name: "t", version: "1" },
});
const CALL = message(2, "tools/call", {
  name: "resume_workflow",
  arguments: { pauseId: "p", decision: "{}" },
});

/** An instance that serves the endpoint at `/mcp`; each tool call waits for `answer`. */
async function world() {
  const fake = fakeApp();
  const answer = deferred<undefined>();
  const state = { calls: 0 };
  const { app } = fake;
  const resolved = app.resolve.bind(app) as (token: unknown) => unknown;
  Object.assign(app, {
    name: "drain-app",
    resolve: (token: unknown) =>
      token === AnyoneAuthenticator ? new AnyoneAuthenticator() : resolved(token),
    resume: async () => {
      state.calls += 1;
      await answer.promise;
      return { status: ExecutionStatus.Finished, output: { ok: true } };
    },
  });
  const listener = mcpHttpListener(fake.app, {
    endpoint: DrainMcp,
    authenticator: AnyoneAuthenticator,
    base: "/mcp",
  });
  const server = await serveAppHttp(fake.app, {
    port: 0,
    host: "127.0.0.1",
    handleSignals: false,
    drainTimeout: seconds(10),
    routes: [{ pathPrefix: "/mcp", handler: listener }],
  });
  running.push(server);
  const url = `http://127.0.0.1:${String(server.port)}/mcp`;
  const post = (body: string, session?: string) =>
    fetch(url, {
      method: "POST",
      headers: { ...MCP, ...(session === undefined ? {} : { "mcp-session-id": session }) },
      body,
    });
  const notifications = (session: string) =>
    fetch(url, { headers: { accept: "text/event-stream", "mcp-session-id": session } });
  const connected = async (): Promise<string> => {
    const opened = await post(INIT);
    await opened.text();
    return opened.headers.get("mcp-session-id") ?? "";
  };
  const isCut = () => fake.logged.some(({ code }) => code === "http.drain-cut-short");
  return { ...fake, server, answer, state, post, notifications, connected, isCut };
}

describe("#1617: MCP clients at a stop", () => {
  it("one that is only connected: its stream ends, the stop ends at once and whole", async () => {
    const { server, connected, notifications, isCut, events } = await world();
    const stream = await notifications(await connected());
    expect(stream.status).toBe(200);
    const read = stream.text();

    // no clock is moved: nothing waits for the deadline, or for a grace
    await server.close();

    await expect(read).resolves.toBe("");
    expect(isCut()).toBe(false);
    expect(events).toEqual(["close undefined"]);
  });

  it("one with a running call: its stream ends, the call is waited for and answered, and only then the application closes", async () => {
    const { server, connected, notifications, post, answer, state, isCut, events } = await world();
    const session = await connected();
    const read = (await notifications(session)).text();
    const called = post(CALL, session).then((response) => response.text());
    await until(() => state.calls === 1);

    const closing = server.close();
    await expect(read).resolves.toBe("");
    for (let at = 0; at < 20; at += 1) await turn();
    expect(events).toEqual([]);
    answer.resolve(undefined);

    expect(await called).toContain('"id":2');
    await closing;
    expect(isCut()).toBe(false);
    expect(events).toEqual(["close undefined"]);
  });

  it("a call that outlasts drainTimeout still makes the stop one that was cut short", async () => {
    const { server, connected, post, state, answer, isCut, clock } = await world();
    const called = post(CALL, await connected())
      .then((response) => response.text())
      .catch(() => "cut");
    await until(() => state.calls === 1);

    const closing = server.close();
    for (let at = 0; at < 20; at += 1) await turn();
    void clock.advance(seconds(10));
    await closing;
    answer.resolve(undefined);
    await called;

    expect(isCut()).toBe(true);
  });

  it("during the drain: a new session is refused, a new stream of a busy one is opened and ended with the hint, an idle one is gone", async () => {
    const { app, connected, notifications, post, answer, state } = await world();
    const [busy, idle] = [await connected(), await connected()];
    const called = post(CALL, busy).then((response) => response.text());
    await until(() => state.calls === 1);

    // the streams' part of the drain alone: a server of one's own that still listens
    drainStreams(app);

    const refused = await post(INIT);
    expect([refused.status, await refused.json()]).toEqual([
      503,
      expect.objectContaining({ code: "mcp.instance-stopping" }),
    ]);
    const later = await notifications(busy);
    expect([later.status, await later.text()]).toEqual([200, "retry: 1000\n\n"]);
    expect((await notifications(idle)).status).toBe(404);
    answer.resolve(undefined);
    expect(await called).toContain('"id":2');
    const over = await post(CALL, busy);
    expect(over.status).toBe(404);
  });

  it("the handler's own `drain()` ends them too", async () => {
    const { app, connected, notifications } = await world();
    const read = (await notifications(await connected())).text();
    await createAppHttpHandler(app).drain();
    await expect(read).resolves.toBe("");
  });
});
