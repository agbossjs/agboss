/**
 * #1609 (review of the reconnect): one session of a server serves every caller of the application whose tenant is not signed
 * (`mcp-propagated-tenant.test.ts` has the others). It is opened as the
 * application was at its start, never as the caller whose call opens it again; a 404 that only says "not your session" to one
 * caller leaves it open for the others; and a session given up is ended on the server too.
 */
import { AsyncLocalStorage } from "node:async_hooks";
import { generateKeyPairSync, randomUUID } from "node:crypto";
import { createServer, type RequestListener } from "node:http";
import type { AddressInfo } from "node:net";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StreamableHTTPServerTransport } from "@modelcontextprotocol/sdk/server/streamableHttp.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import { afterEach, describe, expect, it, vi } from "vitest";
import { z } from "zod";
import { ExecutionStatus } from "../../../src/app/types.js";
import { McpTransport } from "../../../src/config/mcp-server-config.js";
import { McpError } from "../../../src/core/error-families/remote-errors.js";
import { currentFrame, runInFrame } from "../../../src/flow/context/frame.js";
import { HttpAuthResult, type HttpAuthRequest } from "../../../src/http/http-auth.js";
import { HttpAuthenticator } from "../../../src/http/http-authenticator.js";
import { Clock, SystemClock } from "../../../src/infrastructure/clock.js";
import { Logger, SilentLogger } from "../../../src/infrastructure/logger.js";
import { McpEndpoint } from "../../../src/mcp/mcp-endpoint.decorator.js";
import { mcpHttpListener } from "../../../src/mcp/mcp-http-listener.js";
import {
  rememberContextMeshSettings,
  rememberMeshSettings,
} from "../../../src/mesh/mesh-settings.js";
import { connectMcpServers, mcpServer } from "../../../src/tools/index.js";
import { defaultTransport, type TransportFactory } from "../../../src/tools/mcp/connect.js";
import { testFrame } from "../../helpers/frame.js";
import { MESH_DEFAULTS } from "../../helpers/mesh-settings.js";
import { headerOf, ORIGIN, receiverOf } from "../../helpers/mesh-http-peer.js";
import { fakeMcpServer } from "./fake-server.js";
import { ChatStart } from "../../testing/fixtures/desk.workflow.js";

/** Whom the host serves now, in a context of its own: what `getHeaders()` reads. */
const who = new AsyncLocalStorage<string>();

const ctx = { signal: new AbortController().signal, reportCost: () => undefined };
const OK = expect.objectContaining({ kind: "ok" }) as unknown;
const FAILED = expect.objectContaining({ kind: "error" }) as unknown;

const closers: (() => Promise<void>)[] = [];
afterEach(async () => {
  for (const close of closers.splice(0).reverse()) await close();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

async function listening(handler: RequestListener): Promise<string> {
  const server = createServer(handler);
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  closers.push(async () => {
    server.closeAllConnections();
    await new Promise((resolve) => server.close(resolve));
  });
  return `http://127.0.0.1:${String((server.address() as AddressInfo).port)}/mcp`;
}

/** Every request the client sends, by its JSON-RPC method (`DELETE` for the end of a session); `answers` stands in for the server. */
function watchedFetch() {
  const real = fetch;
  const sent: string[] = [];
  const answers = new Map<
    string,
    (signal: AbortSignal | undefined, body: string) => Promise<Response>
  >();
  vi.stubGlobal("fetch", (input: string | URL, init: RequestInit = {}) => {
    const body = typeof init.body === "string" ? init.body : "{}";
    const rpc =
      init.method === "POST" ? (JSON.parse(body) as { method: string }).method : undefined;
    const name = rpc ?? init.method ?? "GET";
    sent.push(name);
    const answer = answers.get(name);
    return answer === undefined ? real(input, init) : answer(init.signal ?? undefined, body);
  });
  return { answers, count: (name: string) => sent.filter((one) => one === name).length };
}

/** A server on the official SDK whose session is its opener's: a call is answered with the tenant that opened it. */
async function foreignServer() {
  const sessions = new Map<string, StreamableHTTPServerTransport>();
  const state = { field: "q" };
  const url = await listening((req, res) => {
    const header = req.headers["mcp-session-id"];
    const known = typeof header === "string" ? sessions.get(header) : undefined;
    if (header !== undefined) {
      if (known === undefined) res.writeHead(404).end();
      else void known.handleRequest(req, res);
      return;
    }
    const tenant = String(req.headers["x-tenant"] ?? "service");
    const mcp = new McpServer({ name: "kb", version: "1.0.0" }, { capabilities: { tools: {} } });
    mcp.server.setRequestHandler(ListToolsRequestSchema, () => ({
      tools: [
        {
          name: "whoami",
          inputSchema: { type: "object", properties: { [state.field]: { type: "string" } } },
        },
      ],
    }));
    mcp.server.setRequestHandler(CallToolRequestSchema, () => ({
      content: [{ type: "text", text: tenant }],
    }));
    const transport: StreamableHTTPServerTransport = new StreamableHTTPServerTransport({
      sessionIdGenerator: () => randomUUID(),
      onsessioninitialized: (id) => void sessions.set(id, transport),
      onsessionclosed: (id) => void sessions.delete(id),
    });
    void mcp.connect(transport).then(() => transport.handleRequest(req, res));
  });
  return { url, sessions, state };
}

const tenantHeader = () => {
  const tenant = who.getStore();
  return Promise.resolve<Record<string, string>>(
    tenant === undefined ? {} : { "x-tenant": tenant },
  );
};

async function whoamiAt(url: string) {
  const kb = mcpServer("kb", { headers: tenantHeader });
  const tool = kb.tool({
    tool: "whoami",
    description: "Whom the session serves",
    input: z.object({ q: z.string() }),
    output: z.string(),
  });
  const connections = await connectMcpServers(
    { kb: { transport: McpTransport.Http, url } },
    [kb],
    [tool],
    {},
  );
  closers.push(() => connections.close());
  const call = () => tool.invoke({ q: "x" }, ctx);
  return { connections, call, as: (tenant: string) => who.run(tenant, call) };
}

const service = { kind: "ok", value: "service" };

describe("#1609: a session opened again belongs to the application, not to the caller that opened it", () => {
  it("getHeaders() of its handshake reads the host's context of the start", async () => {
    const { url, sessions } = await foreignServer();
    const { call, as } = await whoamiAt(url);
    expect([await call(), await as("bob")]).toEqual([service, service]);
    sessions.clear();
    await call();

    const answers = [await as("alice"), await as("bob"), await call()];

    expect(answers).toEqual([service, service, service]);
  });

  it("a session lost and met by a caller of another identity is still found lost, and opened again", async () => {
    const { url, sessions } = await foreignServer();
    const { as } = await whoamiAt(url);
    sessions.clear();

    expect([await as("alice"), await as("alice")]).toEqual([FAILED, service]);
  });
});

@McpEndpoint({ name: "desk-mcp", version: "1.0.0", tools: [ChatStart] })
class DeskMcp {}

@HttpAuthenticator()
class TenantAuthenticator {
  authenticate(request: HttpAuthRequest) {
    const tenantId = request.http.headers["x-tenant"];
    return HttpAuthResult.authenticated({
      ownerId: "service",
      ...(typeof tenantId === "string" ? { tenant: { tenantId } } : {}),
    });
  }
}

/** The MCP listener of an AGBoss application, `resume_workflow` its tool; `runs` counts what it ran. */
async function agbossServer(isMesh: boolean) {
  const runs: unknown[] = [];
  const app = {
    name: "b",
    resume: (request: unknown) => {
      runs.push(request);
      return Promise.resolve({ status: ExecutionStatus.Finished, output: { ok: true } });
    },
    resolve: (token: unknown) =>
      token === Logger
        ? new SilentLogger()
        : token === Clock
          ? new SystemClock()
          : new TenantAuthenticator(),
  };
  if (isMesh) {
    const settings = { ...receiverOf({ propagateTenant: true }).settings, endpoints: [DeskMcp] };
    rememberMeshSettings(app, () => settings);
  }
  const handler = mcpHttpListener(app as never, {
    endpoint: DeskMcp,
    authenticator: TenantAuthenticator,
    publicUrl: ORIGIN,
    base: "/mcp",
  });
  return { runs, url: await listening(handler) };
}

async function resumeAt(url: string, transport?: TransportFactory) {
  const desk = mcpServer("desk", { headers: tenantHeader });
  const tool = desk.tool({
    tool: "resume_workflow",
    description: "Answers a pause",
    input: z.object({
      pauseId: z.string(),
      decision: z.string().optional(),
      reply: z.string().optional(),
    }),
    output: z.unknown(),
  });
  const target = { application: "b", endpoint: "desk-mcp" };
  const connections = await connectMcpServers(
    { desk: { transport: McpTransport.Http, url, target } },
    [desk],
    [tool],
    {},
    transport,
  );
  closers.push(() => connections.close());
  return () => tool.invoke({ pauseId: "p", decision: "{}" }, ctx);
}

/** `error`: the server said that it is no session of this caller, so nothing ran. */
const NOT_THEIRS = expect.objectContaining({
  kind: "error",
  cause: expect.objectContaining({
    message: expect.stringContaining("mcp.session-not-found") as unknown,
  }) as unknown,
}) as unknown;

describe("#1609: a 404 that only says 'not your session'", () => {
  it("leaves the session to the callers it serves: none opened, none piled up on the server", async () => {
    const watched = watchedFetch();
    const { url, runs } = await agbossServer(false);
    const call = await resumeAt(url);

    const answers: unknown[] = [];
    for (let turn = 0; turn < 5; turn += 1) answers.push(await who.run("acme", call), await call());

    expect(answers).toEqual(Array.from({ length: 5 }, () => [NOT_THEIRS, OK]).flat());
    expect(runs).toHaveLength(5);
    expect(watched.count("initialize")).toBe(1);
    expect(watched.count("DELETE")).toBe(0);
  });

  it("a mesh peer given another tenant than its session's: named and signed as its call is, it is not sent again", async () => {
    const watched = watchedFetch();
    const { url, runs } = await agbossServer(true);
    // a signer that names a tenant the client does not know of: the call goes in the application's own session
    const signed: TransportFactory = (name, server, headers) =>
      defaultTransport(name, server, headers, ({ method, body }) =>
        headerOf({
          method,
          url: `${ORIGIN}/mcp`,
          body: typeof body === "string" ? body : "",
          ...(currentFrame() === undefined ? {} : { tenantId: "acme" }),
        }),
      );
    const call = await resumeAt(url, signed);
    const frame = testFrame();
    const hop = { application: "a", start: "a-start", executionId: "e-1" };
    const inMesh = { ...frame, execution: { ...frame.execution, mesh: { chain: [hop] } } };

    const answers = [
      await call(),
      await runInFrame(inMesh, call),
      await runInFrame(inMesh, call),
      await call(),
    ];

    expect(answers).toEqual([OK, NOT_THEIRS, NOT_THEIRS, OK]);
    expect(runs).toHaveLength(2);
    expect(watched.count("tools/call")).toBe(4);
    expect(watched.count("initialize")).toBe(1);
  });

  it("asks once for all the calls refused together", async () => {
    const watched = watchedFetch();
    const { url } = await agbossServer(false);
    const call = await resumeAt(url);
    let release = (): void => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    watched.answers.set("ping", async (_signal, body) => {
      await held;
      const { id } = JSON.parse(body) as { id: number };
      return Response.json({ jsonrpc: "2.0", id, result: {} });
    });

    const refused = Promise.all(["a", "b", "c"].map((tenant) => who.run(tenant, call)));
    await vi.waitFor(() => {
      expect(watched.count("tools/call")).toBe(3);
      expect(watched.count("ping")).toBe(1);
    });
    release();

    expect(await refused).toEqual([NOT_THEIRS, NOT_THEIRS, NOT_THEIRS]);
    expect(watched.count("ping")).toBe(1);
    expect(await call()).toEqual(OK);
    expect(watched.count("initialize")).toBe(1);
  });

  it("an answer that says neither keeps the session: only a 404 to its opener ends it", async () => {
    const watched = watchedFetch();
    const { url } = await agbossServer(false);
    const call = await resumeAt(url);
    watched.answers.set("ping", () => Promise.resolve(new Response("", { status: 503 })));

    expect(await who.run("acme", call)).toEqual(NOT_THEIRS);
    expect(await call()).toEqual(OK);
    expect(watched.count("initialize")).toBe(1);
  });
});

describe("#1609: a session given up", () => {
  it("is ended on the server: one opened to tools that changed, however often it is tried", async () => {
    const watched = watchedFetch();
    const { url, sessions, state } = await foreignServer();
    const { call } = await whoamiAt(url);
    sessions.clear();
    await call();
    state.field = "other";

    for (let turn = 0; turn < 3; turn += 1)
      expect(await call()).toMatchObject({ cause: expect.any(McpError.Contract) as unknown });

    expect(watched.count("initialize")).toBe(4);
    expect(sessions.size).toBe(0);
  });

  it("a list that fails ends it too", async () => {
    const watched = watchedFetch();
    const { url, sessions } = await foreignServer();
    watched.answers.set("tools/list", () => Promise.resolve(new Response("", { status: 500 })));

    await expect(whoamiAt(url)).rejects.toBeInstanceOf(McpError.Unavailable);

    expect(watched.count("DELETE")).toBe(1);
    expect(sessions.size).toBe(0);
  });

  it.each([
    ["refuses", () => Promise.reject(new Error("reset"))],
    [
      "never answers",
      (signal: AbortSignal | undefined) =>
        new Promise<Response>((_, reject) => {
          signal?.addEventListener("abort", () => {
            reject(new Error("aborted"));
          });
        }),
    ],
  ])("a server that %s the end holds nobody up for long", async (_name, answer) => {
    const watched = watchedFetch();
    const { url } = await foreignServer();
    watched.answers.set("tools/list", () => Promise.resolve(new Response("", { status: 500 })));
    watched.answers.set("DELETE", answer);
    vi.useFakeTimers({ toFake: ["setTimeout", "clearTimeout", "performance"] });

    const failing = whoamiAt(url).catch((error: unknown) => error);
    await vi.waitFor(async () => {
      expect(watched.count("DELETE")).toBe(1);
      await Promise.resolve();
    });
    await vi.advanceTimersByTimeAsync(2000);

    expect(await failing).toBeInstanceOf(McpError.Unavailable);
  });

  it("one the server lost is ended with its opener's identity, and its failure is nobody's", async () => {
    const watched = watchedFetch();
    const { url, sessions } = await foreignServer();
    const { as } = await whoamiAt(url);
    sessions.clear();
    await as("alice");

    await vi.waitFor(() => {
      expect(watched.count("DELETE")).toBe(1);
    });
    expect(await as("alice")).toEqual(service);
  });
});

describe("#1609: a server over stdio, declared an AGBoss application that trusts the signed tenant", () => {
  it("has one process, whatever tenant calls: nothing is signed there", async () => {
    const echo = {
      name: "echo",
      inputSchema: {},
      outputSchema: {},
      call: () => ({ content: [], structuredContent: { ok: true } }),
    };
    const waiting = [await fakeMcpServer([echo]), await fakeMcpServer([echo])];
    const started = vi.fn<TransportFactory>(() => {
      const next = waiting.shift();
      if (next === undefined) throw new Error("a third process");
      return next;
    });
    const local = mcpServer("local");
    const tool = local.tool({
      tool: "echo",
      description: "Echoes",
      input: z.object({}),
      output: z.unknown(),
    });
    const server = {
      transport: McpTransport.Stdio as const,
      command: "unused",
      target: { application: "trusting", endpoint: "local-mcp" },
    };
    const connections = await connectMcpServers({ local: server }, [local], [tool], {}, started);
    closers.push(() => connections.close());
    const frame = testFrame();
    rememberContextMeshSettings(frame.execution.tenant.application, {
      ...MESH_DEFAULTS,
      application: "caller",
      keys: { signingKey: generateKeyPairSync("ed25519").privateKey, peers: new Map() },
      clock: new SystemClock(),
      peers: new Map([["trusting", { allowEndpoints: undefined, propagateTenant: true }]]),
    } as never);
    const hop = { application: "a", start: "a-start", executionId: "e-1" };
    const inMesh = { ...frame, execution: { ...frame.execution, mesh: { chain: [hop] } } };

    const answer = await runInFrame(inMesh, () => tool.invoke({}, ctx));

    expect(answer).toMatchObject({ kind: "ok" });
    expect(started).toHaveBeenCalledTimes(1);
  });
});

describe("#1609: the end of the application's connections", () => {
  it("cancels no request the server answered while the session opened", async () => {
    const watched = watchedFetch();
    const { url } = await agbossServer(false);
    const call = await resumeAt(url);
    expect(await call()).toEqual(OK);

    for (const close of closers.splice(0).reverse()) await close();

    expect(watched.count("tools/list")).toBe(1);
    expect(watched.count("notifications/cancelled")).toBe(0);
  });
});
