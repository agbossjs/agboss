/**
 * #1609 (A2A and MCP review): a remote MCP server that drops its session — a restart, an idle timeout — answers 404 to a
 * request that carries the session's id. The next call opens a new session; the call that met the 404 is made again only
 * where a repeat is allowed: named, signed, to an AGBoss application. Also here: a call lives as long as its tool's own
 * `timeout`, and every page of `tools/list` is read.
 */
import { randomUUID } from "node:crypto";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { McpTransport } from "../../../src/config/mcp-server-config.js";
import { McpError } from "../../../src/core/error-families/remote-errors.js";
import { runInFrame } from "../../../src/flow/context/frame.js";
import { connectMcpServers, mcpServer } from "../../../src/tools/index.js";
import { MAY_HAVE_RUN } from "../../../src/tools/mcp/call-failure.js";
import { defaultTransport } from "../../../src/tools/mcp/connect.js";
import { minutes } from "../../../src/units/index.js";
import { testFrame } from "../../helpers/frame.js";

const ctx = { signal: new AbortController().signal, reportCost: () => undefined };

/** A step of an application: its calls carry `_meta.callId`. */
const inMesh = () => {
  const frame = testFrame();
  const hop = { application: "caller-application", start: "caller-workflow-start" };
  const chain = [{ ...hop, executionId: "caller-execution" }];
  return { ...frame, execution: { ...frame.execution, mesh: { chain } } };
};

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  vi.useRealTimers();
  for (const close of closers.splice(0).reverse()) await close();
});

const textOf = async (req: IncomingMessage): Promise<string> => {
  const chunks: Buffer[] = [];
  for await (const chunk of req) chunks.push(chunk as Buffer);
  return Buffer.concat(chunks).toString("utf8");
};

/** What a server says of a session it does not have: the official SDK's words, or an AGBoss listener's. */
const UNKNOWN_SESSION = {
  foreign: { jsonrpc: "2.0", error: { code: -32001, message: "Session not found" }, id: null },
  agboss: { code: "mcp.session-not-found", error: "no such session" },
};

/** An MCP server on a local port with a session per client; `drop()` forgets every session. */
async function served(kind: keyof typeof UNKNOWN_SESSION) {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const got: { rpc: string | undefined; session: string | undefined }[] = [];
  const ran: unknown[] = [];
  const state = {
    isDown: false,
    /** Holds every answer until it resolves. */
    hold: undefined as Promise<void> | undefined,
    field: "q",
    work: undefined as (() => Promise<void>) | undefined,
  };
  const opened = async (): Promise<StreamableHTTPServerTransport> => {
    const mcp = new McpServer({ name: "kb", version: "1.0.0" }, { capabilities: { tools: {} } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: "pay",
          inputSchema: { type: "object", properties: { [state.field]: { type: "string" } } },
        },
      ],
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, async (request) => {
      ran.push(request.params._meta?.callId);
      await state.work?.();
      return { content: [{ type: "text", text: "paid" }] };
    });
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => void sessions.set(id, transport),
    });
    await mcp.connect(transport);
    closers.push(() => mcp.close());
    return transport;
  };
  const answered = async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const body = await textOf(req);
    const parsed = (body === "" ? undefined : JSON.parse(body)) as { method?: string } | undefined;
    const header = req.headers["mcp-session-id"];
    const session = typeof header === "string" ? header : undefined;
    got.push({ rpc: parsed?.method, session });
    await state.hold;
    if (state.isDown) {
      res.writeHead(503).end();
      return;
    }
    const transport = session === undefined ? await opened() : sessions.get(session);
    if (transport === undefined) {
      res
        .writeHead(404, { "content-type": "application/json" })
        .end(JSON.stringify(UNKNOWN_SESSION[kind]));
      return;
    }
    await transport.handleRequest(req, res, parsed);
  };
  const server = createServer((req, res) => void answered(req, res));
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  const count = (rpc: string) => got.filter((one) => one.rpc === rpc).length;
  return {
    ran,
    state,
    count,
    url: `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`,
    drop: () => {
      sessions.clear();
    },
  };
}

async function connected(url: string, target?: { application: string; endpoint: string }) {
  const kb = mcpServer("kb");
  const pay = kb.tool({
    tool: "pay",
    description: "Pays",
    input: z.object({ q: z.string() }),
    output: z.string(),
  });
  const connections = await connectMcpServers(
    { kb: { transport: McpTransport.Http, url, ...(target === undefined ? {} : { target }) } },
    [kb],
    [pay],
    {},
    (name, resolved, headers) => defaultTransport(name, resolved, headers, () => "signed"),
  );
  closers.push(() => connections.close());
  return { pay, connections };
}

const AGBOSS = { application: "kb-application", endpoint: "kb-mcp-endpoint" };
const PAID = { kind: "ok", value: "paid" };

describe("#1609: a remote MCP server dropped the session", () => {
  it("another server: the call that met the 404 is not repeated, the next opens a new session", async () => {
    const server = await served("foreign");
    const { pay } = await connected(server.url);
    expect(await pay.invoke({ q: "a" }, ctx)).toEqual(PAID);
    server.drop();

    const failed = await runInFrame(inMesh(), () => pay.invoke({ q: "b" }, ctx));
    const calls = server.count("tools/call");
    const next = await pay.invoke({ q: "c" }, ctx);

    expect(failed).toMatchObject({ kind: "error", cause: expect.any(McpError.Unavailable) });
    expect(String((failed as { cause: Error }).cause)).toContain(MAY_HAVE_RUN);
    expect(calls).toBe(2);
    expect(next).toEqual(PAID);
    expect(server.count("initialize")).toBe(2);
  });

  it("an AGBoss application: the same call is made again in the new session, under its one callId", async () => {
    const server = await served("agboss");
    const { pay } = await connected(server.url, AGBOSS);
    server.drop();

    const frame = inMesh();
    const result = await runInFrame(frame, () => pay.invoke({ q: "a" }, ctx));

    expect(result).toEqual(PAID);
    expect(server.ran).toEqual([frame.step.idempotencyKey]);
    expect(server.count("tools/call")).toBe(2);
  });

  it("an AGBoss application, a call with no callId: not repeated, the next opens a new session", async () => {
    const server = await served("agboss");
    const { pay } = await connected(server.url, AGBOSS);
    server.drop();

    const failed = await pay.invoke({ q: "a" }, ctx);
    const calls = server.count("tools/call");

    expect(failed).toMatchObject({ kind: "error" });
    expect(calls).toBe(1);
    expect(await pay.invoke({ q: "b" }, ctx)).toEqual(PAID);
  });

  it("a session dropped again and again: the call is repeated once, never more", async () => {
    const server = await served("agboss");
    const { pay } = await connected(server.url, AGBOSS);
    server.drop();
    const dropping = setInterval(server.drop, 0);

    const failed = await runInFrame(inMesh(), async () => {
      try {
        return await pay.invoke({ q: "a" }, ctx);
      } finally {
        clearInterval(dropping);
      }
    });

    expect(failed).toBeDefined();
    expect(server.count("tools/call")).toBeLessThanOrEqual(2);
  });

  it("calls that come together after it open one new session", async () => {
    const server = await served("foreign");
    const { pay } = await connected(server.url);
    server.drop();
    await pay.invoke({ q: "a" }, ctx);

    const results = await Promise.all(["b", "c", "d"].map((q) => pay.invoke({ q }, ctx)));

    expect(results).toEqual([PAID, PAID, PAID]);
    expect(server.count("initialize")).toBe(2);
  });

  it("a call still at work in the old session is not cut by the new one", async () => {
    const server = await served("foreign");
    const { pay } = await connected(server.url);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    server.state.work = () => held;
    const slow = pay.invoke({ q: "slow" }, ctx);
    await vi.waitFor(() => {
      expect(server.ran).toHaveLength(1);
    });
    server.state.work = undefined;
    server.drop();
    await pay.invoke({ q: "a" }, ctx);
    expect(await pay.invoke({ q: "b" }, ctx)).toEqual(PAID);

    release();

    expect(await slow).toEqual(PAID);
  });

  it("a server that cannot be reached for the new session: the call certainly did not run; a later one tries again", async () => {
    const server = await served("foreign");
    const { pay } = await connected(server.url);
    server.drop();
    await pay.invoke({ q: "a" }, ctx);
    const before = server.count("tools/call");
    server.state.isDown = true;

    const failed = await pay.invoke({ q: "b" }, ctx);
    server.state.isDown = false;

    expect(failed).toMatchObject({ kind: "error", cause: { isNotExecuted: true } });
    expect(server.count("tools/call")).toBe(before);
    expect(await pay.invoke({ q: "c" }, ctx)).toEqual(PAID);
  });

  it("a server whose tools changed meanwhile is refused, as at startup", async () => {
    const server = await served("foreign");
    const { pay } = await connected(server.url);
    server.drop();
    await pay.invoke({ q: "a" }, ctx);
    const before = server.count("tools/call");
    server.state.field = "other";

    expect(await pay.invoke({ q: "b" }, ctx)).toMatchObject({
      kind: "error",
      cause: expect.any(McpError.Contract) as unknown,
    });
    expect(server.count("tools/call")).toBe(before);
  });

  it("a call given up while the new session opens ends with its own reason", async () => {
    const server = await served("foreign");
    const { pay } = await connected(server.url);
    server.drop();
    await pay.invoke({ q: "a" }, ctx);
    const abort = new AbortController();
    const reason = new Error("the caller left");

    const call = pay.invoke({ q: "b" }, { ...ctx, signal: abort.signal });
    abort.abort(reason);

    expect(await call).toMatchObject({ kind: "error", cause: reason });
    expect(await pay.invoke({ q: "c" }, ctx)).toEqual(PAID);
  });

  it("closed after it: no session is opened any more", async () => {
    const server = await served("foreign");
    const { pay, connections } = await connected(server.url);
    server.drop();
    await pay.invoke({ q: "a" }, ctx);

    const late = pay.invoke({ q: "b" }, ctx);
    await connections.close();

    expect(await late).toMatchObject({ kind: "error", cause: expect.any(McpError.Unavailable) });
    expect(await pay.invoke({ q: "c" }, ctx)).toMatchObject({ kind: "error" });
    expect(server.count("tools/call")).toBe(1);
  });
});

/** A server in this process whose `tools/list` and `tools/call` are the test's own. */
async function inProcess(
  pages: (cursor: string | undefined) => { tools: string[]; nextCursor?: string },
  call: () => Promise<void> = () => Promise.resolve(),
  listing: () => Promise<void> = () => Promise.resolve(),
) {
  const mcp = new McpServer({ name: "kb", version: "1.0.0" }, { capabilities: { tools: {} } });
  const asked: (string | undefined)[] = [];
  mcp.server.setRequestHandler(ListToolsRequestSchema, async (request) => {
    const cursor = request.params?.cursor;
    asked.push(cursor);
    await listing();
    const { tools, ...next } = pages(cursor);
    return { tools: tools.map((name) => ({ name, inputSchema: { type: "object" } })), ...next };
  });
  mcp.server.setRequestHandler(CallToolRequestSchema, async () => {
    await call();
    return { content: [{ type: "text", text: "paid" }] };
  });
  const [client, server] = InMemoryTransport.createLinkedPair();
  await mcp.connect(server);
  const kb = mcpServer("kb");
  const pay = kb.tool({
    tool: "pay",
    description: "Pays",
    input: z.object({}),
    output: z.string(),
    timeout: minutes(5),
  });
  const connecting = connectMcpServers(
    { kb: { transport: McpTransport.Stdio, command: "unused" } },
    [kb],
    [pay],
    {},
    () => client,
  );
  return { asked, pay, connecting };
}

describe("#1609: the tools a server lists", () => {
  it("are read page by page, to the last", async () => {
    const { asked, pay, connecting } = await inProcess((cursor) =>
      cursor === undefined
        ? { tools: ["a"], nextCursor: "2" }
        : cursor === "2"
          ? { tools: ["b"], nextCursor: "3" }
          : { tools: ["pay"] },
    );
    const connections = await connecting;

    expect(await pay.invoke({}, ctx)).toEqual(PAID);
    expect(asked).toEqual([undefined, "2", "3"]);
    await connections.close();
  });

  it("a cursor given again ends the reading", async () => {
    const { asked, connecting } = await inProcess((cursor) => ({
      tools: cursor === undefined ? ["pay"] : [],
      nextCursor: cursor === "2" ? "3" : "2",
    }));
    const connections = await connecting;

    expect(asked).toEqual([undefined, "2", "3"]);
    await connections.close();
  });
});

describe("#1609: a server that never ends its list, or its handshake", () => {
  const LISTS_TOO_MUCH = expect.objectContaining({
    message: expect.stringMatching(/lists more than/u) as unknown,
  }) as unknown;
  const failureOf = async (connecting: Promise<unknown>): Promise<unknown> =>
    connecting.then(
      () => "connected",
      (error: unknown) => error,
    );

  it("ever new cursors: refused at the page limit; a list that ends there is read", async () => {
    let page = 0;
    const endless = await inProcess(() => ({ tools: [], nextCursor: String((page += 1)) }));
    const failed = await failureOf(endless.connecting);

    expect(failed).toBeInstanceOf(McpError.Contract);
    expect(failed).toEqual(LISTS_TOO_MUCH);
    expect(endless.asked).toHaveLength(1000);

    let last = 0;
    const long = await inProcess(() =>
      (last += 1) === 1000 ? { tools: ["pay"] } : { tools: [], nextCursor: String(last) },
    );
    const connections = await long.connecting;
    expect(await long.pay.invoke({}, ctx)).toEqual(PAID);
    await connections.close();
  });

  it("too many tools in all: refused, no further page asked; as many as the limit are read", async () => {
    const named = (count: number) => Array.from({ length: count }, (_, at) => `t-${String(at)}`);
    let page = 0;
    const many = await inProcess(() => ({ tools: named(6000), nextCursor: String((page += 1)) }));
    const failed = await failureOf(many.connecting);

    expect(failed).toBeInstanceOf(McpError.Contract);
    expect(failed).toEqual(LISTS_TOO_MUCH);
    expect(many.asked).toHaveLength(2);

    const full = await inProcess(() => ({ tools: [...named(9999), "pay"] }));
    await (await full.connecting).close();
    expect(full.asked).toHaveLength(1);
  });

  it("slow pages, each within the SDK's own minute: given up two minutes after the start", async () => {
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });
    let page = 0;
    const slow = await inProcess(
      () => ({ tools: [], nextCursor: String((page += 1)) }),
      undefined,
      () => new Promise((resolve) => setTimeout(resolve, 50_000)),
    );
    const failing = failureOf(slow.connecting);

    await vi.advanceTimersByTimeAsync(119_000);
    expect(slow.asked).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(1000);

    expect(await failing).toMatchObject({ code: "mcp.unavailable", isNotExecuted: true });
    await vi.advanceTimersByTimeAsync(200_000);
    expect(slow.asked).toHaveLength(3);
    expect(vi.getTimerCount()).toBe(0);
  });

  it("close() ends a session that is still opening, at once", async () => {
    const server = await served("foreign");
    const { pay, connections } = await connected(server.url);
    server.drop();
    await pay.invoke({ q: "a" }, ctx);
    let release = (): void => undefined;
    server.state.hold = new Promise<void>((resolve) => (release = resolve));
    const late = pay.invoke({ q: "b" }, ctx);
    await vi.waitFor(() => {
      expect(server.count("initialize")).toBe(2);
    });

    await connections.close();

    expect(await late).toMatchObject({ kind: "error", cause: { isNotExecuted: true } });
    release();
  });
});

describe("#1609: a tool that declares a long timeout", () => {
  it("is not cut at the SDK's minute: its own timeout bounds the call", async () => {
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    const work = { isReached: false };
    const { pay, connecting } = await inProcess(
      () => ({ tools: ["pay"] }),
      () => {
        work.isReached = true;
        return held;
      },
    );
    const connections = await connecting;
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout"] });

    const call = pay.invoke({}, ctx);
    for (let turn = 0; !work.isReached && turn < 100; turn += 1)
      await new Promise((resolve) => setImmediate(resolve));
    expect(work.isReached).toBe(true);
    vi.advanceTimersByTime(120_000);
    release();

    expect(await call).toEqual(PAID);
    vi.useRealTimers();
    await connections.close();
  });
});
