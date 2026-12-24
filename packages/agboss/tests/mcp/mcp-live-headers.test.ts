/**
 * #1619: the headers of an MCP server are read from the secret at every request, and a 401 of the server's
 * authentication renews the secret and sends the call once more, the very same call. A real Streamable HTTP server of the
 * official SDK with a gate before it: its sessions, its open stream and what it ran are what the tests read.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpTransport } from "../../src/config/mcp-server-config.js";
import { McpError } from "../../src/core/error-families/remote-errors.js";
import { bearer } from "../../src/environments/define-env.js";
import { secret } from "../../src/environments/secret.js";
import { runInFrame } from "../../src/flow/context/frame.js";
import { connectMcpServers, mcpServer } from "../../src/tools/index.js";
import { MESH_HTTP_HEADER } from "../../src/mesh/mesh-http.js";
import { MAY_HAVE_RUN } from "../../src/tools/mcp/call-failure.js";
import { defaultTransport } from "../../src/tools/mcp/connect.js";
import { testFrame } from "../helpers/frame.js";
import { rotating, TestStore } from "../environments/support/rotating.js";

const key = secret("MCP_LIVE_KEY");
const team = secret("MCP_LIVE_TEAM");
const ctx = { signal: new AbortController().signal, reportCost: () => undefined };

/** A step of an application: its calls carry `_meta.callId`. */
const inMesh = () => {
  const frame = testFrame();
  const hop = { application: "caller-application", start: "caller-workflow-start" };
  const chain = [{ ...hop, executionId: "caller-execution" }];
  return { ...frame, execution: { ...frame.execution, mesh: { chain } } };
};

/** What `call` gives inside a step: a call that has an idempotency key, so that it may be sent again. */
const inStep = <T>(call: () => Promise<T>): Promise<T> => runInFrame(inMesh(), call);

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
});

/** One HTTP request the server got: its method, the JSON-RPC method, the credential, the session and the body. */
interface Got {
  readonly http: string;
  readonly rpc: string | undefined;
  readonly authorization: string | undefined;
  readonly session: string | undefined;
  readonly body: string;
}

const textOf = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

/** An answer of the gate in the server's place; `undefined` lets the request in. */
type Gate = (got: Got, res: ServerResponse) => boolean;

const unauthorized = (res: ServerResponse, body = "denied", type = "text/plain"): true => {
  res.writeHead(401, { "content-type": type, "www-authenticate": "Bearer" }).end(body);
  return true;
};

/** An MCP server on a local port that admits `state.accepted`, with what it got and what its tool ran. */
async function served() {
  const got: Got[] = [];
  const ran: unknown[] = [];
  const state: {
    accepted: string;
    gate: Gate | undefined;
    work: (() => Promise<void>) | undefined;
  } = { accepted: "k1", gate: undefined, work: undefined };
  const mcp = new McpServer({ name: "kb", version: "1.0.0" }, { capabilities: { tools: {} } });
  mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
    tools: [
      { name: "pay", inputSchema: { type: "object", properties: { q: { type: "string" } } } },
    ],
  }));
  mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
    ran.push(request.params._meta?.callId);
    await state.work?.();
    return { content: [{ type: "text", text: "paid" }] };
  });
  const transport = new StreamableHTTPServerTransport({ sessionIdGenerator: () => randomUUID() });
  await mcp.connect(transport);
  const answered = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await textOf(req);
    const parsed = (body === "" ? undefined : JSON.parse(body)) as { method?: string } | undefined;
    const session = req.headers["mcp-session-id"];
    const one: Got = {
      http: req.method ?? "",
      rpc: parsed?.method,
      authorization: req.headers.authorization,
      session: typeof session === "string" ? session : undefined,
      body,
    };
    got.push(one);
    if (state.gate?.(one, res) === true) return;
    if (one.authorization !== `Bearer ${state.accepted}`) {
      unauthorized(res);
      return;
    }
    await transport.handleRequest(req, res, parsed);
  };
  const server = createServer((req, res) => void answered(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    await mcp.close();
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const url = `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
  return {
    got,
    ran,
    state,
    transport,
    url,
    calls: () => got.filter((one) => one.rpc === "tools/call"),
  };
}

/** The server's tool as an application calls it, its credential from a store that holds `k1`. */
async function connected(
  server: { readonly url: string },
  options: {
    readonly headers?: Record<string, unknown>;
    readonly stores?: readonly (readonly [unknown, TestStore])[];
    readonly dynamic?: () => Promise<Record<string, string>>;
    /** The server is no AGBoss application: nothing says that it knows a repeated call. */
    readonly isForeign?: boolean;
  } = {},
) {
  const store = new TestStore("k1");
  const live = await rotating([[key, store], ...(options.stores ?? [])]);
  const kb = mcpServer("kb", options.dynamic === undefined ? {} : { headers: options.dynamic });
  const pay = kb.tool({
    tool: "pay",
    description: "Pays",
    input: z.object({ q: z.string() }),
    output: z.string(),
  });
  const connections = await connectMcpServers(
    {
      kb: {
        transport: McpTransport.Http,
        url: server.url,
        headers: (options.headers ?? { Authorization: bearer(key) }) as never,
        ...(options.isForeign === true
          ? {}
          : {
              target: { application: "kb-application", endpoint: "kb-mcp-endpoint" },
            }),
      },
    },
    [kb],
    [pay],
    live.env,
    // signed, as the mesh of an application with a key does
    (name, resolved, headers) => defaultTransport(name, resolved, headers, () => "signed"),
  );
  closers.push(async () => {
    await connections.close();
    await live.manager.close();
  });
  return { store, pay, ...live };
}

describe("#1619: an MCP server's headers are live", () => {
  it("a secret rotated by its interval reaches the next request, in the same session, with no 401", async () => {
    const server = await served();
    const { store, pay, clock } = await connected(server);
    await pay.invoke({ q: "a" }, ctx);

    store.value = "k2";
    server.state.accepted = "k2";
    await clock.advance(60_000 as never);
    const second = await pay.invoke({ q: "b" }, ctx);

    expect(second).toEqual({ kind: "ok", value: "paid" });
    expect(server.calls().map((one) => one.authorization)).toEqual(["Bearer k1", "Bearer k2"]);
    const [first, last] = server.calls();
    expect(last?.session).toBe(first?.session);
    expect(first?.session).toBeDefined();
  });

  it("a 401 renews the secret and sends the same call once more: one call run, one tool result", async () => {
    const server = await served();
    const { store, pay } = await connected(server);
    store.value = "k2";
    server.state.accepted = "k2";

    const frame = inMesh();
    const result = await runInFrame(frame, () => pay.invoke({ q: "a" }, ctx));

    expect(result).toEqual({ kind: "ok", value: "paid" });
    const [refused, sent, ...more] = server.calls();
    expect(more).toEqual([]);
    expect([refused?.authorization, sent?.authorization]).toEqual(["Bearer k1", "Bearer k2"]);
    // the whole message: the JSON-RPC id, the arguments, `_meta.callId`
    expect(sent?.body).toBe(refused?.body);
    expect(server.ran).toEqual([frame.step.idempotencyKey]);
    expect(store.asked).toBe(2);
  });

  it("a peer that did the work and then answers 401 gets the same callId again, once, never a third time", async () => {
    const server = await served();
    const { store, pay } = await connected(server);
    store.value = "k2";
    const did: unknown[] = [];
    server.state.gate = (got, res) => {
      if (got.rpc !== "tools/call") return false;
      did.push(
        (JSON.parse(got.body) as { params: { _meta?: { callId?: string } } }).params._meta?.callId,
      );
      return unauthorized(res);
    };

    const frame = inMesh();
    const result = await runInFrame(frame, () => pay.invoke({ q: "a" }, ctx));

    expect(result).toMatchObject({ kind: "error" });
    expect(did).toEqual([frame.step.idempotencyKey, frame.step.idempotencyKey]);
  });

  it("a call made outside an execution has no idempotency key: sent once, it may have run", async () => {
    const server = await served();
    const { store, pay, secrets } = await connected(server);
    store.value = "k2";
    server.state.accepted = "k2";

    const failed = await pay.invoke({ q: "a" }, ctx);

    expect(failed).toMatchObject({ kind: "error", cause: expect.any(McpError.Unavailable) });
    expect(String((failed as { cause: Error }).cause)).toContain(MAY_HAVE_RUN);
    expect(server.calls()).toHaveLength(1);
    await vi.waitFor(() => {
      expect(secrets[0]?.reveal()).toBe("k2");
    });
    expect(await pay.invoke({ q: "b" }, ctx)).toEqual({ kind: "ok", value: "paid" });
  });

  it("a call to a server that is no AGBoss application is sent once: it may have run, and the next has the new credential", async () => {
    const server = await served();
    const { store, pay, secrets } = await connected(server, { isForeign: true });
    store.value = "k2";
    server.state.accepted = "k2";
    // what it says of itself changes nothing
    server.state.gate = (_got, res) => {
      res.setHeader(MESH_HTTP_HEADER, "v1");
      return false;
    };

    const failed = await inStep(() => pay.invoke({ q: "a" }, ctx));

    expect(failed).toMatchObject({ kind: "error" });
    expect(String((failed as { cause: Error }).cause)).toContain(MAY_HAVE_RUN);
    expect(server.calls()).toHaveLength(1);
    await vi.waitFor(() => {
      expect(secrets[0]?.reveal()).toBe("k2");
    });
    expect(await inStep(() => pay.invoke({ q: "b" }, ctx))).toEqual({ kind: "ok", value: "paid" });
  });

  it("a 401 the store has no other value for is sent once", async () => {
    const server = await served();
    const { store, pay } = await connected(server);
    server.state.accepted = "elsewhere";

    expect(await pay.invoke({ q: "a" }, ctx)).toMatchObject({ kind: "error" });

    expect(server.calls()).toHaveLength(1);
    expect(store.asked).toBe(2);
  });

  it("a 401 that answers the message itself is the server's, not its authentication's: never sent again", async () => {
    const server = await served();
    const { store, pay } = await connected(server);
    store.value = "k2";
    server.state.gate = (got, res) => {
      if (got.rpc !== "tools/call") return false;
      const { id } = JSON.parse(got.body) as { id: number };
      const error = { code: -32001, message: "the bank said 401" };
      return unauthorized(res, JSON.stringify({ jsonrpc: "2.0", id, error }), "application/json");
    };

    expect(await pay.invoke({ q: "a" }, ctx)).toMatchObject({ kind: "error" });

    expect(server.calls()).toHaveLength(1);
  });

  it.each([
    ["403", (res: ServerResponse) => res.writeHead(403).end("no")],
    ["500", (res: ServerResponse) => res.writeHead(500).end("no")],
    ["a dropped connection", (res: ServerResponse) => res.destroy()],
    [
      "a part of an answer, then a drop",
      (res: ServerResponse) => {
        res.writeHead(200, { "content-type": "application/json" });
        res.write('{"jsonrpc"', () => res.destroy());
      },
    ],
  ])("%s is never sent again", async (_name, answer) => {
    const server = await served();
    const { store, pay } = await connected(server);
    store.value = "k2";
    server.state.gate = (got, res) => {
      if (got.rpc !== "tools/call") return false;
      answer(res);
      return true;
    };

    expect(await pay.invoke({ q: "a" }, ctx)).toMatchObject({ kind: "error" });

    expect(server.calls()).toHaveLength(1);
    expect(store.asked).toBe(1);
  });

  it("a call given up while the secret is fetched is not sent again when the fetch ends", async () => {
    const server = await served();
    const { store, pay, secrets } = await connected(server);
    let open = (): void => undefined;
    store.gate = new Promise((resolve) => {
      open = resolve;
    });
    store.value = "k2";
    server.state.accepted = "k2";
    const abort = new AbortController();

    const call = inStep(() => pay.invoke({ q: "a" }, { ...ctx, signal: abort.signal }));
    await vi.waitFor(() => {
      expect(store.asked).toBe(2);
    });
    abort.abort(new Error("the caller left"));
    await call.catch(() => undefined);
    open();
    await vi.waitFor(() => {
      expect(secrets[0]?.reveal()).toBe("k2");
    });
    // a call after it: whatever the first would still send has gone before
    expect(await pay.invoke({ q: "b" }, ctx)).toEqual({ kind: "ok", value: "paid" });

    expect(server.calls().map((one) => one.authorization)).toEqual(["Bearer k1", "Bearer k2"]);
    expect(server.ran).toHaveLength(1);
  });

  it("the error of a refused call shows neither the old value nor the new one", async () => {
    const server = await served();
    const { store, pay } = await connected(server);
    store.value = "rotated-secret-2";
    server.state.gate = (got, res) =>
      got.rpc === "tools/call" &&
      unauthorized(res, `bad ${String(got.authorization)}, was Bearer k1, not rotated-secret-2`);

    const failed = await inStep(() => pay.invoke({ q: "a" }, ctx));

    expect(server.calls()).toHaveLength(2);
    const { message, cause } = failed as { message: string; cause: Error };
    for (const text of [message, String(cause), String(cause.stack)])
      expect(text).not.toContain("rotated-secret-2");
  });

  it("a secret the store cannot renew once it was refused: McpError.Unavailable, nothing sent", async () => {
    const server = await served();
    const { store, pay } = await connected(server);
    server.state.accepted = "k2";
    store.isDown = true;
    await inStep(() => pay.invoke({ q: "a" }, ctx));
    const before = server.got.length;

    const failed = await pay.invoke({ q: "b" }, ctx);

    expect(failed).toMatchObject({ kind: "error", cause: expect.any(McpError.Unavailable) });
    expect(server.got).toHaveLength(before);
  });

  it("a header secret beside the credential is fetched again and served on", async () => {
    const server = await served();
    const teamStore = new TestStore("t1");
    const { store, pay, secrets } = await connected(server, {
      headers: { Authorization: bearer(key), "x-team": team },
      stores: [[team, teamStore]],
    });
    store.value = "k2";
    server.state.accepted = "k2";
    teamStore.isDown = true;

    expect(await inStep(() => pay.invoke({ q: "a" }, ctx))).toEqual({ kind: "ok", value: "paid" });

    expect(teamStore.asked).toBe(2);
    expect(secrets[1]?.reveal()).toBe("t1");
  });

  it("getHeaders() that names the credential itself: its refusal withholds no header secret beside it", async () => {
    const server = await served();
    server.state.accepted = "class-token";
    const { store, pay, secrets } = await connected(server, {
      dynamic: () => Promise.resolve({ authorization: "Bearer class-token" }),
      headers: { Authorization: "Bearer never-sent", "x-team": key },
    });
    server.state.accepted = "another";
    store.isDown = true;

    await pay.invoke({ q: "a" }, ctx);
    await vi.waitFor(() => {
      expect(store.asked).toBe(2);
    });

    expect(server.calls().map((one) => one.authorization)).toEqual(["Bearer class-token"]);
    expect(secrets[0]?.reveal()).toBe("k1");
  });
});

describe("#1619: what a rotation does to an MCP connection that lives long", () => {
  it("Streamable HTTP: the open stream stays as it was opened, the session goes on with the new credential", async () => {
    const server = await served();
    const { store, pay, clock } = await connected(server);
    const opened = () => server.got.filter((one) => one.http === "GET");
    await vi.waitFor(() => {
      expect(opened()).toHaveLength(1);
    });

    store.value = "k2";
    server.state.accepted = "k2";
    await clock.advance(60_000 as never);
    await pay.invoke({ q: "a" }, ctx);

    // the stream was neither closed nor opened again for the rotation
    expect(opened().map((one) => one.authorization)).toEqual(["Bearer k1"]);
    expect(server.got.filter((one) => one.rpc === "initialize")).toHaveLength(1);
    expect(server.calls().at(-1)?.session).toBe(opened()[0]?.session);

    // a stream the server ends is opened again, with the value of the moment
    server.transport.closeStandaloneSSEStream();
    await vi.waitFor(
      () => {
        expect(opened().map((one) => one.authorization)).toEqual(["Bearer k1", "Bearer k2"]);
      },
      { timeout: 10_000 },
    );
  });

  it("stdio: a process keeps the value it was started with; the next start gives the new one", async () => {
    const script = `
      const lines = require("node:readline").createInterface({ input: process.stdin });
      const send = (id, result) => console.log(JSON.stringify({ jsonrpc: "2.0", id, result }));
      lines.on("line", (line) => {
        const { id, method, params } = JSON.parse(line);
        if (method === "initialize") send(id, { protocolVersion: params.protocolVersion, capabilities: { tools: {} }, serverInfo: { name: "s", version: "1" } });
        if (method === "tools/list") send(id, { tools: [{ name: "pay", inputSchema: { type: "object", properties: { q: { type: "string" } } } }] });
        if (method === "tools/call") send(id, { content: [{ type: "text", text: process.env.KEY + " " + process.argv[1] }] });
      });`;
    const store = new TestStore("k1");
    const { env, manager, clock } = await rotating([[key, store]]);
    closers.push(() => manager.close());
    const start = async () => {
      const kb = mcpServer("kb");
      const pay = kb.tool({
        tool: "pay",
        description: "Pays",
        input: z.object({ q: z.string() }),
        output: z.string(),
      });
      const config = {
        transport: McpTransport.Stdio as const,
        command: process.execPath,
        args: ["-e", script, key as never],
        env: { KEY: key },
      };
      const connections = await connectMcpServers({ kb: config }, [kb], [pay], env);
      return { pay, connections };
    };
    const running = await start();

    store.value = "k2";
    await clock.advance(60_000 as never);

    expect(await running.pay.invoke({ q: "a" }, ctx)).toEqual({ kind: "ok", value: "k1 k1" });
    await running.connections.close();
    const again = await start();
    expect(await again.pay.invoke({ q: "a" }, ctx)).toEqual({ kind: "ok", value: "k2 k2" });
    await again.connections.close();
  });
});
